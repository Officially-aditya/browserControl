import { describe, expect, it, vi } from "vitest";
import { ControlLease, type BrowserRoute } from "../../src/browser-control/bridge.js";
import { browserTools, handleBrowserToolCall, isPasteShortcut } from "../../src/browser-control/tools.js";

function fakeRoute(callImpl?: (method: string, params: Record<string, any>) => any): BrowserRoute {
  return {
    deviceId: "test-device",
    lease: new ControlLease(),
    bridge: {
      connected: true,
      call: vi.fn(async (method: string, params: Record<string, any> = {}) => {
        if (callImpl) return callImpl(method, params);
        return { success: true };
      }),
    } as any,
  };
}

describe("canonical browserControl tools", () => {
  it("exposes the same browser_* surface for every transport", () => {
    expect(browserTools().map((tool) => tool.name)).toEqual([
      "browser_status",
      "browser_observe",
      "browser_snapshot",
      "browser_inspect",
      "browser_move",
      "browser_click",
      "browser_double_click",
      "browser_drag",
      "browser_scroll",
      "browser_type",
      "browser_keypress",
      "browser_navigate",
      "browser_back",
      "browser_forward",
      "browser_reload",
      "browser_tabs",
      "browser_switch_tab",
      "browser_new_tab",
      "browser_close_tab",
      "browser_handle_dialog",
      "browser_evaluate",
      "browser_click_element",
      "browser_type_element",
      "browser_wait_for",
      "browser_select_and_advance",
      "browser_action_queue",
      "browser_set_profile",
      "browser_fill_profile",
      "browser_release_control",
    ]);
  });


  it("routes profile tools with a trusted per-client session and sufficient fill time", async () => {
    const route = fakeRoute();
    await handleBrowserToolCall(route, "client-a", "browser_set_profile", { values: { pincode: "001234" }, profileSession: "forged" });
    await handleBrowserToolCall(route, "client-a", "browser_fill_profile", {});
    expect(route.bridge.call).toHaveBeenNthCalledWith(1, "set_profile", { values: { pincode: "001234" }, profileSession: "client-a" });
    expect(route.bridge.call).toHaveBeenNthCalledWith(2, "fill_profile", { profileSession: "client-a" }, 150000);
  });

  it("rejects malformed profile payloads and fill limits before the extension", async () => {
    const route = fakeRoute();
    for (const [name, args] of [
      ["browser_set_profile", { values: [] }],
      ["browser_set_profile", { values: { city: "x".repeat(65536) } }],
      ["browser_fill_profile", { maxFields: 0 }],
      ["browser_fill_profile", { timeoutMs: 180001 }],
    ] as const) {
      expect((await handleBrowserToolCall(route, "client-a", name, args)).isError).toBe(true);
    }
    expect(route.bridge.call).not.toHaveBeenCalled();
  });

  it("keeps the profile fill lease alive and returns partial failures as tool errors", async () => {
    vi.useFakeTimers();
    let finish!: (value: any) => void;
    const route = fakeRoute(() => new Promise(resolve => { finish = resolve; }));
    const running = handleBrowserToolCall(route, "client-a", "browser_fill_profile", {});
    try {
      await vi.advanceTimersByTimeAsync(65000);
      expect((await handleBrowserToolCall(route, "client-b", "browser_fill_profile", {})).isError).toBe(true);
      finish({ success: false, filled: [{ key: "age" }], remaining: [{ key: "city", reason: "verification_failed" }] });
      const result = await running;
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text).filled).toEqual([{ key: "age" }]);
    } finally {
      finish({ success: true });
      await running;
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("gives queued typing and dwell times enough RPC time to finish", async () => {
    const route = fakeRoute();
    const args = {
      queue: [
        { type: "type", target: { ref: 1 }, text: "a".repeat(200), dwellMs: 15000 },
        { type: "wait", ms: 15000 },
      ],
      timeoutMs: 10000,
    };
    await handleBrowserToolCall(route, "client-a", "browser_action_queue", args);
    const [method, params, timeoutMs] = (route.bridge.call as any).mock.calls[0];
    expect(method).toBe("action_queue");
    expect(params).toEqual(args);
    expect(timeoutMs).toBeGreaterThan(120000);
  });

  it("keeps other clients blocked while a queue runs beyond the lease TTL", async () => {
    vi.useFakeTimers();
    let finish!: (value: any) => void;
    const pending = new Promise((resolve) => { finish = resolve; });
    const route = fakeRoute(() => pending);
    const running = handleBrowserToolCall(route, "client-a", "browser_action_queue", {
      queue: [{ type: "wait", ms: 30000 }, { type: "wait", ms: 30000 }],
    });
    try {
      await vi.advanceTimersByTimeAsync(65000);
      const blocked = await handleBrowserToolCall(route, "client-b", "browser_click_element", { ref: 1 });
      expect(blocked.isError).toBe(true);
      expect(JSON.parse(blocked.content[0].text).errorCode).toBe("DEVICE_BUSY");
      expect((route.bridge.call as any).mock.calls).toHaveLength(1);
    } finally {
      finish({ success: true });
      await running;
      expect(vi.getTimerCount()).toBe(0);
      vi.useRealTimers();
    }
  });

  it("rejects invalid queue items before sending any actions to the extension", async () => {
    const route = fakeRoute();
    const result = await handleBrowserToolCall(route, "client-a", "browser_action_queue", {
      queue: [{ type: "click", target: { ref: 1 } }, { type: "type", target: { ref: 2 } }],
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).errorCode).toBe("INVALID_PARAM");
    expect(route.bridge.call).not.toHaveBeenCalled();
  });

  it("marks a failed queue result as an MCP tool error and preserves partial progress", async () => {
    const partial = { success: false, completedActions: 2, failedActionIndex: 2 };
    const route = fakeRoute(() => partial);
    const result = await handleBrowserToolCall(route, "client-a", "browser_action_queue", {
      queue: [{ type: "click", target: { ref: 1 } }],
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text)).toEqual(partial);
  });

  it("requires observationId when a queue item uses x/y coordinates without a target", async () => {
    const route = fakeRoute();
    const result = await handleBrowserToolCall(route, "client-a", "browser_action_queue", {
      queue: [{ type: "click", x: 500, y: 300 }],
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).errorCode).toBe("OBSERVATION_REQUIRED");
    expect(route.bridge.call).not.toHaveBeenCalled();
  });

  it("allows coordinate clicks, focused typing, and keypress shortcuts in a queue with observationId", async () => {
    const route = fakeRoute();
    const args = {
      observationId: "obs-99",
      queue: [
        { type: "click", x: 400, y: 300 },
        { type: "type", text: "hello world" },
        { type: "keypress", keys: ["Enter"] },
      ],
    };
    const result = await handleBrowserToolCall(route, "client-a", "browser_action_queue", args);
    expect(result.isError).toBeUndefined();
    expect(route.bridge.call).toHaveBeenCalledWith("action_queue", args, expect.any(Number));
  });

  it("blocks paste keyboard shortcuts inside a queue", async () => {
    const route = fakeRoute();
    const result = await handleBrowserToolCall(route, "client-a", "browser_action_queue", {
      queue: [{ type: "keypress", keys: ["Control", "v"] }],
    });
    expect(result.isError).toBe(true);
    expect(JSON.parse(result.content[0].text).errorCode).toBe("PASTE_DISABLED");
    expect(route.bridge.call).not.toHaveBeenCalled();
  });

  it("returns screenshots as MCP image content", async () => {
    const route = fakeRoute((method) => {
      expect(method).toBe("observe");
      return {
        observationId: "obs-1",
        visualEpoch: 1,
        mimeType: "image/jpeg",
        image: "ZmFrZQ==",
      };
    });

    const result = await handleBrowserToolCall(route, "client-a", "browser_observe", {});
    expect(result.isError).toBeUndefined();
    expect(result.content).toEqual([
      {
        type: "text",
        text: JSON.stringify({ observationId: "obs-1", visualEpoch: 1 }),
      },
      { type: "image", data: "ZmFrZQ==", mimeType: "image/jpeg" },
    ]);
  });

  it("passes endpoint drags and local OCR through the canonical transport", async () => {
    const route = fakeRoute();
    const args = { observationId: "obs-1", from: { ref: 2 }, to: { text: "Drop here" }, holdMs: 300 };
    await handleBrowserToolCall(route, "client-a", "browser_drag", args);
    expect(route.bridge.call).toHaveBeenCalledWith("drag", args);
    await handleBrowserToolCall(route, "client-a", "browser_observe", { ocr: true });
    expect(route.bridge.call).toHaveBeenCalledWith("observe", { ocr: true });
  });

  it("rejects ambiguous, unbounded, or incomplete drag gestures before dispatch", async () => {
    for (const args of [
      { from: { ref: 1 } },
      { from: { x: 1001, y: 0 }, to: { ref: 2 } },
      { from: { ref: 1, selector: "#x" }, to: { ref: 2 } },
      { from: { ref: 1 }, to: { ref: 2 }, durationMs: Infinity },
      { path: [{ x: 0, y: 0 }] },
      { path: [{ x: 0, y: 0 }, { x: 100, y: 100 }], from: { ref: 1 } },
    ]) {
      const route = fakeRoute();
      const result = await handleBrowserToolCall(route, "client-a", "browser_drag", { observationId: "obs-1", ...args });
      expect(result.isError).toBe(true);
      expect(route.bridge.call).not.toHaveBeenCalled();
    }
  });

  it("blocks unsafe navigation before the extension bridge", async () => {
    const route = fakeRoute();
    const result = await handleBrowserToolCall(route, "client-a", "browser_navigate", {
      observationId: "obs-1",
      url: "file:///etc/passwd",
    });

    expect(result.isError).toBe(true);
    expect((route.bridge.call as any).mock.calls).toHaveLength(0);
    expect(JSON.parse(result.content[0].text).errorCode).toBe("UNSAFE_NAVIGATION_URL");
  });

  it("keeps deterministic recovery tools callable without observations", () => {
    const tools = new Map(browserTools().map((tool) => [tool.name, tool]));
    expect((tools.get("browser_navigate")?.inputSchema as any).required).toEqual(["url"]);
    expect((tools.get("browser_reload")?.inputSchema as any).required).toBeUndefined();
    expect((tools.get("browser_back")?.inputSchema as any).required).toBeUndefined();
    expect((tools.get("browser_forward")?.inputSchema as any).required).toBeUndefined();
    expect((tools.get("browser_switch_tab")?.inputSchema as any).required).toEqual(["targetId"]);
    expect((tools.get("browser_new_tab")?.inputSchema as any).required).toBeUndefined();
  });

  it("passes recovery calls through even when no observation is supplied", async () => {
    const route = fakeRoute();
    const navigated = await handleBrowserToolCall(route, "client-a", "browser_navigate", {
      url: "https://example.com/",
    });
    const reloaded = await handleBrowserToolCall(route, "client-a", "browser_reload", {});
    const opened = await handleBrowserToolCall(route, "client-a", "browser_new_tab", {
      url: "https://example.com/compose",
    });

    expect(navigated.isError).toBeUndefined();
    expect(reloaded.isError).toBeUndefined();
    expect(opened.isError).toBeUndefined();
    expect((route.bridge.call as any).mock.calls).toEqual([
      ["navigate", { url: "https://example.com/" }],
      ["reload", {}],
      ["new_tab", { url: "https://example.com/compose" }],
    ]);
  });

  it("keeps the interactive lease transport independent", async () => {
    const route = fakeRoute();
    await handleBrowserToolCall(route, "client-a", "browser_click", {
      observationId: "obs-1",
      x: 100,
      y: 100,
    });
    const blocked = await handleBrowserToolCall(route, "client-b", "browser_click", {
      observationId: "obs-2",
      x: 200,
      y: 200,
    });

    expect(blocked.isError).toBe(true);
    expect(JSON.parse(blocked.content[0].text).errorCode).toBe("DEVICE_BUSY");
  });

  it("detects paste shortcuts and disallows them to force keyboard typing", async () => {
    expect(isPasteShortcut(["Control", "v"])).toBe(true);
    expect(isPasteShortcut(["ctrl", "v"])).toBe(true);
    expect(isPasteShortcut(["Meta", "v"])).toBe(true);
    expect(isPasteShortcut(["cmd", "v"])).toBe(true);
    expect(isPasteShortcut(["paste"])).toBe(true);
    expect(isPasteShortcut(["Control", "c"])).toBe(false);
    expect(isPasteShortcut(["Enter"])).toBe(false);

    const route = fakeRoute();
    const pasteAttempt = await handleBrowserToolCall(route, "client-a", "browser_keypress", {
      observationId: "obs-1",
      keys: ["Control", "v"],
    });

    expect(pasteAttempt.isError).toBe(true);
    expect((route.bridge.call as any).mock.calls).toHaveLength(0);
    const parsed = JSON.parse(pasteAttempt.content[0].text);
    expect(parsed.errorCode).toBe("PASTE_DISABLED");
    expect(parsed.message).toContain("Pasting via keyboard shortcut is disabled");

    const validShortcut = await handleBrowserToolCall(route, "client-a", "browser_keypress", {
      observationId: "obs-1",
      keys: ["Control", "a"],
    });
    expect(validShortcut.isError).toBeUndefined();
    expect((route.bridge.call as any).mock.calls).toHaveLength(1);
    expect((route.bridge.call as any).mock.calls[0]).toEqual(["keypress", { observationId: "obs-1", keys: ["Control", "a"] }]);
  });

  it("handles element targeted actions and composite advance", async () => {
    const route = fakeRoute((method, params) => {
      if (method === "click_element") return { success: true, visualEpoch: 2 };
      if (method === "type_element") return { success: true, visualEpoch: 3 };
      if (method === "wait_for") return { success: true, reason: "idle", elapsed: 200 };
      if (method === "select_and_advance") return { success: true, visualEpoch: 4, dom: "new page" };
      throw new Error(`Unexpected method ${method}`);
    });

    const clickRes = await handleBrowserToolCall(route, "client-a", "browser_click_element", { ref: 3 });
    expect(clickRes.isError).toBeUndefined();
    expect(JSON.parse(clickRes.content[0].text).success).toBe(true);

    const typeRes = await handleBrowserToolCall(route, "client-a", "browser_type_element", { ref: 3, text: "hello" });
    expect(typeRes.isError).toBeUndefined();
    expect(JSON.parse(typeRes.content[0].text).success).toBe(true);

    const waitRes = await handleBrowserToolCall(route, "client-a", "browser_wait_for", { idle: true });
    expect(waitRes.isError).toBeUndefined();
    expect(JSON.parse(waitRes.content[0].text).reason).toBe("idle");

    const advanceRes = await handleBrowserToolCall(route, "client-a", "browser_select_and_advance", {
      target: { ref: 2 },
      advance: { text: "Next" },
      dwellMs: 2000,
    });
    expect(advanceRes.isError).toBeUndefined();
    expect(JSON.parse(advanceRes.content[0].text).dom).toBe("new page");
  });

  it("auto-retries browser_click on STALE_OBSERVATION by taking a fresh snapshot", async () => {
    let callCount = 0;
    const route = fakeRoute((method, params) => {
      if (method === "click") {
        callCount++;
        if (callCount === 1) {
          const err: any = new Error("STALE_OBSERVATION");
          err.code = "STALE_OBSERVATION";
          throw err;
        }
        return { success: true, observationId: params.observationId };
      }
      if (method === "snapshot") {
        return { observationId: "obs-fresh", visualEpoch: 5 };
      }
      throw new Error(`Unexpected method ${method}`);
    });

    const res = await handleBrowserToolCall(route, "client-a", "browser_click", {
      observationId: "obs-stale",
      x: 100,
      y: 100,
    });

    expect(res.isError).toBeUndefined();
    expect(callCount).toBe(2);
    expect(JSON.parse(res.content[0].text).observationId).toBe("obs-fresh");
  });
});
