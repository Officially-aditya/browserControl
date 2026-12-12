import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, describe, expect, it, vi } from "vitest";
import { gaussianRandom, humanClickPoint } from "../../extension/human-input.js";

const source = ts.createSourceFile(
  "service-worker.js",
  readFileSync(new URL("../../extension/service-worker.js", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
  ts.ScriptKind.JS,
);
function functionSource(name) {
  const statement = source.statements.find(
    (node) => ts.isFunctionDeclaration(node) && node.name?.text === name,
  );
  if (!statement) throw new Error(`Missing service-worker function: ${name}`);
  return statement.getText(source);
}

const clickPointDeclaration = source.statements
  .filter(ts.isVariableStatement)
  .flatMap((node) => [...node.declarationList.declarations])
  .find((node) => node.name.getText(source) === "RANDOMIZED_CLICK_POINT_SCRIPT");
const clickPointScript = new Function(
  "gaussianRandom", "humanClickPoint",
  `return ${clickPointDeclaration.initializer.getText(source)};`,
)(gaussianRandom, humanClickPoint);

// Exercise the real extension queue with browser I/O and human delays stubbed.
function queueHarness(overrides = {}, realTyping = false, realClicks = false) {
  const dependencies = {
    clickElement: vi.fn(async () => ({ success: true })),
    typeElement: vi.fn(async () => ({ success: true })),
    viewport: vi.fn(async () => ({ width: 1400, height: 800 })),
    send: vi.fn(async () => ({ result: { value: { tag: "input" } } })),
    sleep: vi.fn(async () => {}),
    randomBetween: () => 0,
    scrollChunks: (dx, dy) => [{ dx, dy }],
    scrollStepDelayMs: () => 0,
    setPointerFromViewport: vi.fn(),
    setPointerFromRecordPoint: vi.fn(),
    invalidateVisualState: vi.fn(),
    waitFor: vi.fn(async () => ({ success: true, reason: "idle" })),
    snapshot: vi.fn(async () => ({ observationId: "next", dom: "updated page" })),
    ensureAttached: vi.fn(async () => 1),
    humanTypeText: vi.fn(async () => {}),
    dispatchClick: vi.fn(async (x, y) => ({ x, y })),
    RANDOMIZED_CLICK_POINT_SCRIPT: clickPointScript,
    humanClickPoint,
    preClickDelayMs: () => 0,
    clickHoldMs: () => 0,
    clickJitter: () => ({ dx: 0, dy: 0 }),
    pointerMetadata: () => ({ known: true }),
    dispatchKeys: vi.fn(async () => {}),
    resolveElement: vi.fn(async () => ({ x: 100, y: 100, width: 50, height: 20 })),
    assertFresh: vi.fn(() => ({
      tabId: 1,
      sourceRegion: { x: 0, y: 0, width: 1400, height: 800 },
      viewportWidth: 1400,
      viewportHeight: 800,
    })),
    attachedTabId: 1,
    paused: false,
    FOCUS_ELEMENT_SCRIPT: "focus",
    visualEpoch: 1,
    controlContextEpoch: 1,
    ...overrides,
  };
  const run = new Function(
    ...Object.keys(dependencies),
    functionSource("normalizedPointToSource") +
      functionSource("humanMouseMoveTo") +
      (realTyping ? functionSource("typeElement") : "") +
      (realClicks ? functionSource("dispatchClick") + functionSource("mouseClick") + functionSource("clickElement") : "") +
      functionSource("executeActionQueue") +
      `; return { run: executeActionQueue, ${realClicks ? "click: mouseClick, element: clickElement," : ""} changeContext: () => controlContextEpoch++, changeTab: (id) => attachedTabId = id };`,
  )(...Object.values(dependencies));
  return { ...run, ...dependencies };
}

describe("randomized clicks", () => {
  afterEach(() => vi.restoreAllMocks());

  function browserSend(document) {
    return vi.fn(async (method, params) => {
      if (method !== "Runtime.evaluate") return {};
      const value = new Function("document", "innerWidth", "innerHeight", `return ${params.expression};`)(
        document, 1400, 800,
      );
      return { result: { value } };
    });
  }

  function control(rect) {
    const el = {
      closest: (selector) => selector.startsWith("input[") ? null : el,
      getBoundingClientRect: () => rect,
    };
    return el;
  }

  it.each(["standalone", "queue"])("randomizes a %s coordinate click and reports its actual pointer", async (mode) => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const el = control({ left: 600, top: 180, right: 800, bottom: 220 });
    const send = browserSend({ elementFromPoint: () => el });
    const h = queueHarness({ send }, false, true);
    if (mode === "standalone") {
      await h.click({ observationId: "obs-1", x: 500, y: 250, button: "right" });
    } else {
      await h.run({
        observationId: "obs-1",
        queue: [{ type: "click", x: 500, y: 250, button: "right" }],
        waitForIdle: false,
      });
    }
    const press = send.mock.calls.find(([, p]) => p.type === "mousePressed")[1];
    expect(press).toMatchObject({ button: "right", clickCount: 1 });
    expect({ x: press.x, y: press.y }).not.toEqual({ x: 700, y: 200 });
    expect(press.x).toBeGreaterThan(600);
    expect(press.x).toBeLessThan(800);
    expect(press.y).toBeGreaterThan(180);
    expect(press.y).toBeLessThan(220);
    expect(h.setPointerFromRecordPoint).toHaveBeenCalledWith(
      { x: press.x, y: press.y }, expect.objectContaining({ tabId: 1 }), "agent",
    );
    if (mode === "queue") expect(h.snapshot).toHaveBeenCalledOnce();
  });

  it.each(["empty", "overlay", "precise control"])("preserves coordinates for %s", async (kind) => {
    const el = control({ left: 600, top: 180, right: 800, bottom: 220 });
    const overlay = { closest: () => null };
    const elementFromPoint = vi.fn()
      .mockReturnValueOnce(kind === "empty" ? null : kind === "precise control" ? { closest: () => el } : el)
      .mockReturnValue(overlay);
    const send = browserSend({ elementFromPoint });
    const h = queueHarness({ send }, false, true);
    await h.click({ observationId: "obs-1", x: 500, y: 250 });
    expect(send).toHaveBeenCalledWith("Input.dispatchMouseEvent", {
      type: "mousePressed", x: 700, y: 200, button: "left", clickCount: 1,
    });
  });

  it("samples only the visible part of a partially clipped component", async () => {
    vi.spyOn(Math, "random").mockReturnValue(0.5);
    const el = control({ left: -100, top: -50, right: 100, bottom: 20 });
    const send = browserSend({ elementFromPoint: () => el });
    const h = queueHarness({ send }, false, true);
    await h.click({ observationId: "obs-1", x: 0, y: 10 });
    const press = send.mock.calls.find(([, p]) => p.type === "mousePressed")[1];
    expect(press.x).toBeGreaterThan(0);
    expect(press.x).toBeLessThan(100);
    expect(press.y).toBeGreaterThan(0);
    expect(press.y).toBeLessThan(20);
  });

  it.each([-2, 2])("keeps press and release inside tiny element targets with %i jitter", async (offset) => {
    vi.spyOn(Math, "random").mockReturnValue(0.001);
    const rect = { x: 10.8, y: 20.975, width: 1, height: 0.75 };
    const h = queueHarness({
      resolveElement: vi.fn(async () => rect),
      clickJitter: () => ({ dx: offset, dy: offset }),
    }, false, true);
    await h.element({ selector: "#tiny" });
    const events = h.send.mock.calls.filter(([method]) => method === "Input.dispatchMouseEvent");
    expect(events.map(([, p]) => p.type)).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    for (const [, event] of events) {
      expect(event.x).toBeGreaterThan(10.3);
      expect(event.x).toBeLessThan(11.3);
      expect(event.y).toBeGreaterThan(20.6);
      expect(event.y).toBeLessThan(21.35);
    }
    const release = events[2][1];
    expect(h.setPointerFromViewport).toHaveBeenCalledWith(release.x, release.y, 1400, 800, "agent");
  });

  it("keeps coordinate double-clicks precise for text selection", async () => {
    const h = queueHarness({}, false, true);
    await h.click({ observationId: "obs-1", x: 500, y: 250 }, 2);
    expect(h.send).toHaveBeenCalledWith("Input.dispatchMouseEvent", {
      type: "mousePressed", x: 700, y: 200, button: "left", clickCount: 2,
    });
    expect(h.send.mock.calls.some(([method]) => method === "Runtime.evaluate")).toBe(false);
  });
});

describe("extension action queue", () => {
  it("executes actions in order and returns the final snapshot", async () => {
    const order = [];
    const h = queueHarness({
      clickElement: vi.fn(async () => { order.push("click"); return { success: true }; }),
      typeElement: vi.fn(async () => { order.push("type"); return { success: true }; }),
    });
    const result = await h.run({
      queue: [
        { type: "click", target: { ref: 2 }, dwellMs: 0 },
        { type: "type", target: { selector: "#name" }, text: "Ada", dwellMs: 0 },
      ],
      waitForIdle: false,
    });
    expect(order).toEqual(["click", "type"]);
    expect(result).toMatchObject({ success: true, completedActions: 2, observationId: "next" });
    expect(h.snapshot).toHaveBeenCalledOnce();
  });

  it.each(["min", "max"])("queues a known dropdown choice with %s default gaps and one final snapshot", async (edge) => {
    const order = [];
    let opened = false;
    let selected = false;
    const h = queueHarness({
      randomBetween: vi.fn((min, max) => edge === "min" ? min : max),
      sleep: vi.fn(async (ms) => { order.push(ms); }),
      clickElement: vi.fn(async ({ text }) => {
        if (text === "City") opened = true;
        else if (text === "Bangalore" && opened) selected = true;
        else if (text !== "Continue" || !selected) throw new Error("Target unavailable");
        order.push(text);
        return { success: true };
      }),
      snapshot: vi.fn(async () => {
        order.push("snapshot");
        return { observationId: "next", dom: "next page" };
      }),
    });
    const result = await h.run({
      queue: [
        { type: "click", target: { text: "City" } },
        { type: "click", target: { text: "Bangalore" } },
        { type: "click", target: { text: "Continue" } },
      ],
      waitForIdle: false,
    });
    const gap = edge === "min" ? 50 : 100;
    expect(result).toMatchObject({ success: true, completedActions: 3, observationId: "next" });
    expect(order).toEqual(["City", gap, "Bangalore", gap, "Continue", 100, "snapshot"]);
    expect(h.randomBetween.mock.calls).toEqual([[50, 100], [50, 100]]);
    expect(h.snapshot).toHaveBeenCalledOnce();
  });

  it.each([0, 75, 1000])("honors an exact dwellMs of %i without jitter", async (dwellMs) => {
    const h = queueHarness({ randomBetween: vi.fn(() => 100) });
    await h.run({
      queue: [
        { type: "click", target: { text: "City" }, dwellMs },
        { type: "click", target: { text: "Bangalore" }, dwellMs: 0 },
      ],
      waitForIdle: false,
    });
    expect(h.sleep.mock.calls).toEqual(dwellMs === 0 ? [[100]] : [[dwellMs], [100]]);
    expect(h.randomBetween).not.toHaveBeenCalled();
  });

  it("resolves a queued typing target by its placeholder or label text", async () => {
    const h = queueHarness({}, true);
    await h.run({
      queue: [{ type: "type", target: { text: "Email" }, text: "ada@example.com" }],
      waitForIdle: false,
    });
    expect(h.send).toHaveBeenCalledWith("Runtime.evaluate", expect.objectContaining({
      expression: '(focus)(null, null, "Email")',
    }));
    expect(h.humanTypeText).toHaveBeenCalledWith("ada@example.com");
  });

  it("moves the real pointer once per queued coordinate or element hover", async () => {
    const h = queueHarness();
    const result = await h.run({
      observationId: "obs-1",
      queue: [{ type: "move", x: 0, y: 500 }, { type: "move", target: { ref: 2 } }],
      waitForIdle: false,
    });
    expect(result.success).toBe(true);
    expect(h.send.mock.calls).toEqual([
      ["Input.dispatchMouseEvent", { type: "mouseMoved", x: 0, y: 400, button: "none", buttons: 0 }],
      ["Input.dispatchMouseEvent", { type: "mouseMoved", x: 100, y: 100, button: "none", buttons: 0 }],
    ]);
  });

  it("maps queued scroll positions from normalized coordinates and updates the pointer", async () => {
    const h = queueHarness();
    await h.run({
      queue: [{ type: "scroll", x: 0, y: 500, deltaY: 600 }],
      waitForIdle: false,
    });
    expect(h.send).toHaveBeenCalledWith("Input.dispatchMouseEvent", {
      type: "mouseWheel", x: 0, y: 400, deltaX: 0, deltaY: 600,
    });
    expect(h.setPointerFromRecordPoint).toHaveBeenCalledWith({ x: 0, y: 400 }, expect.objectContaining({ viewportWidth: 1400, viewportHeight: 800 }), "agent");
    expect(h.invalidateVisualState).toHaveBeenCalledWith("agent-scroll");
  });

  it("uses the observation crop for queued scrolling without fetching another viewport", async () => {
    const record = {
      tabId: 1,
      sourceRegion: { x: 700, y: 200, width: 400, height: 200 },
      viewportWidth: 1400,
      viewportHeight: 800,
    };
    const h = queueHarness({ assertFresh: vi.fn(() => record) });
    await h.run({
      observationId: "crop",
      queue: [{ type: "scroll", x: 500, y: 500, deltaY: 600 }],
      waitForIdle: false,
    });
    expect(h.assertFresh).toHaveBeenCalledOnce();
    expect(h.send).toHaveBeenCalledWith("Input.dispatchMouseEvent", {
      type: "mouseWheel", x: 900, y: 300, deltaX: 0, deltaY: 600,
    });
    expect(h.setPointerFromRecordPoint).toHaveBeenCalledWith({ x: 900, y: 300 }, record, "agent");
    expect(h.viewport).not.toHaveBeenCalled();
  });

  it.each(["changeContext", "changeTab"])("stops later inputs when %s occurs in the same batch", async (change) => {
    const h = queueHarness();
    h.dispatchClick.mockImplementation(async (x, y) => {
      h[change](2);
      return { x, y };
    });
    const result = await h.run({
      observationId: "obs-1",
      queue: [
        { type: "click", x: 500, y: 250, dwellMs: 0 },
        { type: "keypress", keys: ["Tab"] },
        { type: "type", text: "must not type on another page" },
      ],
      waitForIdle: false,
    });
    expect(result).toMatchObject({ success: false, errorCode: "STALE_OBSERVATION", completedActions: 1, failedActionIndex: 1 });
    expect(h.dispatchKeys).not.toHaveBeenCalled();
    expect(h.humanTypeText).not.toHaveBeenCalled();
  });

  it("runs a planned click, type, Tab, type sequence with only a final snapshot", async () => {
    const h = queueHarness();
    const result = await h.run({
      observationId: "obs-1",
      queue: [
        { type: "click", x: 500, y: 250, dwellMs: 0 },
        { type: "type", text: "Ada", dwellMs: 0 },
        { type: "keypress", keys: ["Tab"], dwellMs: 0 },
        { type: "type", text: "ada@example.com", dwellMs: 0 },
      ],
      waitForIdle: false,
    });
    expect(result).toMatchObject({ success: true, completedActions: 4, observationId: "next" });
    expect(h.humanTypeText.mock.calls).toEqual([["Ada"], ["ada@example.com"]]);
    expect(h.dispatchKeys).toHaveBeenCalledWith(["Tab"]);
    expect(h.assertFresh).toHaveBeenCalledOnce();
    expect(h.viewport).not.toHaveBeenCalled();
    expect(h.snapshot).toHaveBeenCalledOnce();
  });

  it("honors an explicit zero-duration wait", async () => {
    const h = queueHarness();
    await h.run({ queue: [{ type: "wait", ms: 0 }], waitForIdle: false });
    expect(h.sleep.mock.calls[0]).toEqual([0]);
  });

  it("executes coordinate clicks and double-clicks with observation mapping", async () => {
    const h = queueHarness();
    const result = await h.run({
      observationId: "obs-1",
      queue: [
        { type: "click", x: 500, y: 250, dwellMs: 0 },
        { type: "double_click", x: 200, y: 100, button: "left", dwellMs: 0 },
      ],
      waitForIdle: false,
    });
    expect(result).toMatchObject({ success: true, completedActions: 2 });
    expect(h.assertFresh).toHaveBeenCalledWith("obs-1");
    expect(h.dispatchClick).toHaveBeenNthCalledWith(1, 700, 200, "left", 1);
    expect(h.dispatchClick).toHaveBeenNthCalledWith(2, 280, 80, "left", 2);
    expect(h.setPointerFromRecordPoint).toHaveBeenCalledTimes(2);
  });

  it("executes keypress shortcut actions", async () => {
    const h = queueHarness();
    const result = await h.run({
      queue: [{ type: "keypress", keys: ["Enter"], dwellMs: 0 }],
      waitForIdle: false,
    });
    expect(result).toMatchObject({ success: true, completedActions: 1 });
    expect(h.dispatchKeys).toHaveBeenCalledWith(["Enter"]);
    expect(h.invalidateVisualState).toHaveBeenCalledWith("agent-keypress");
  });

  it("types into the focused element when target is omitted", async () => {
    const h = queueHarness();
    const result = await h.run({
      queue: [{ type: "type", text: "direct text", dwellMs: 0 }],
      waitForIdle: false,
    });
    expect(result).toMatchObject({ success: true, completedActions: 1 });
    expect(h.humanTypeText).toHaveBeenCalledWith("direct text");
    expect(h.typeElement).not.toHaveBeenCalled();
    expect(h.invalidateVisualState).toHaveBeenCalledWith("agent-type");
  });

  it("rejects unsupported action types before executing any items", async () => {
    const h = queueHarness();
    await expect(h.run({
      queue: [{ type: "click", target: { ref: 1 } }, { type: "unknown_action" }],
    })).rejects.toThrow(/unsupported.*unknown_action/i);
    expect(h.clickElement).not.toHaveBeenCalled();
  });

  it("reports completed actions and stops at a failing item", async () => {
    const h = queueHarness({
      clickElement: vi.fn()
        .mockResolvedValueOnce({ success: true })
        .mockRejectedValueOnce(new Error("Element not found")),
    });
    const result = await h.run({
      queue: [
        { type: "click", target: { ref: 1 }, dwellMs: 0 },
        { type: "click", target: { selector: "#missing" } },
        { type: "type", target: { ref: 3 }, text: "must not run" },
      ],
    });
    expect(result).toMatchObject({
      success: false, completedActions: 1, failedActionIndex: 1, message: "Element not found",
    });
    expect(h.clickElement).toHaveBeenCalledTimes(2);
    expect(h.typeElement).not.toHaveBeenCalled();
    expect(h.waitFor).not.toHaveBeenCalled();
  });

  it("reports a failed transition wait instead of claiming success", async () => {
    const h = queueHarness({
      waitFor: vi.fn(async () => ({ success: false, reason: "timeout" })),
    });
    const result = await h.run({
      queue: [{ type: "click", target: { text: "Next" } }],
      waitText: ["Next page"], timeoutMs: 500,
    });
    expect(result).toMatchObject({
      success: false, completedActions: 1, waitResult: { success: false, reason: "timeout" },
      observationId: "next",
    });
  });
});
