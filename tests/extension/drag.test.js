import { afterEach, describe, expect, it, vi } from 'vitest';
import { dispatchDragGesture, interpolateDragPath } from '../../extension/drag.js';

afterEach(() => vi.useRealTimers());

describe('bounded local drag execution', () => {
  it('caps a dense zigzag while preserving all waypoints and the final position', () => {
    const path = Array.from({ length: 50 }, (_, i) => ({ x: i % 2 * 2000, y: i * 10 }));
    const moves = interpolateDragPath(path);
    expect(moves.length).toBeLessThanOrEqual(120);
    for (const point of path.slice(1)) expect(moves).toContainEqual(point);
    expect(moves.at(-1)).toEqual(path.at(-1));
  });

  it.each([false, true])('completes %s native drag with the original drag data and releases the button', async native => {
    vi.useFakeTimers();
    let listener;
    const data = { items: [{ mimeType: 'text/plain', data: 'card-1' }], dragOperationsMask: 16 };
    const unsubscribe = vi.fn();
    const send = vi.fn(async (method, params) => {
      if (native && method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) listener({ data });
    });
    const result = dispatchDragGesture({
      path: [{ x: 10, y: 20 }, { x: 500, y: 120 }], send,
      subscribe: fn => { listener = fn; return unsubscribe; },
    });
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual({ point: { x: 500, y: 120 }, mode: native ? 'html' : 'pointer' });
    const dragEvents = send.mock.calls.filter(([method]) => method === 'Input.dispatchDragEvent');
    if (native) {
      expect(dragEvents[0][1].type).toBe('dragEnter');
      expect(dragEvents.at(-1)[1]).toEqual({ type: 'drop', x: 500, y: 120, data });
    } else expect(dragEvents).toEqual([]);
    expect(send).toHaveBeenCalledWith('Input.dispatchMouseEvent', expect.objectContaining({ type: 'mouseReleased', buttons: 0, x: 500, y: 120 }));
    expect(send).toHaveBeenLastCalledWith('Input.setInterceptDrags', { enabled: false });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each(['cancel', 'transport'])('cleans up after a %s failure without sending the remaining moves', async kind => {
    vi.useFakeTimers();
    let moved = 0;
    const unsubscribe = vi.fn();
    const send = vi.fn(async (method, params) => {
      if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved' && params.buttons === 1) {
        moved++;
        if (kind === 'transport') throw new Error('transport failed');
      }
    });
    const result = dispatchDragGesture({
      path: [{ x: 0, y: 0 }, { x: 1000, y: 500 }], send,
      subscribe: () => unsubscribe,
      check: () => { if (moved) throw new Error('cancelled'); },
    });
    const assertion = expect(result).rejects.toThrow(kind === 'transport' ? 'transport failed' : 'cancelled');
    await vi.runAllTimersAsync();
    await assertion;
    expect(moved).toBe(1);
    expect(send).toHaveBeenCalledWith('Input.cancelDragging', {});
    expect(send).toHaveBeenCalledWith('Input.dispatchMouseEvent', expect.objectContaining({ type: 'mouseReleased', buttons: 0 }));
    expect(send).toHaveBeenLastCalledWith('Input.setInterceptDrags', { enabled: false });
    expect(unsubscribe).toHaveBeenCalledOnce();
  });
});
