import { afterEach, describe, expect, it, vi } from 'vitest';
import { normalizedBox, normalizeOcrLines } from '../../extension/observation.js';
import { recognizeScreenshot } from '../../extension/ocr.js';
import { captureViewportScreenshot } from '../../extension/screenshot.js';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

describe('extension observation preprocessing', () => {
  it('normalizes clipped DOM and OCR boxes to the returned crop, independent of DPR', () => {
    expect(normalizedBox({ x: 150, y: 250, width: 200, height: 100 }, { x: 200, y: 200, width: 400, height: 400 }))
      .toEqual({ x: 188, y: 250, bounds: { x: 0, y: 125, width: 375, height: 250 } });
    expect(normalizedBox({ x: 0, y: 0, width: 10, height: 10 }, { x: 20, y: 20, width: 100, height: 100 })).toBeNull();
    const line = { text: '  Drop here\n', confidence: 93.2, bbox: { x0: 200, y0: 100, x1: 400, y1: 200 } };
    const result = normalizeOcrLines([{ paragraphs: [{ lines: [line, { ...line, confidence: 10 }] }] }], 800, 400);
    expect(result.lines).toEqual([{ text: 'Drop here', confidence: 93, x: 375, y: 375, bounds: { x: 250, y: 250, width: 250, height: 250 } }]);
  });

  it('captures compressed images directly and avoids a second encode for unchanged dimensions', async () => {
    const close = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ width: 1000, height: 800, close })));
    const capture = vi.fn(async () => ({ data: 'YQ==' }));
    const result = await captureViewportScreenshot(capture, { width: 1000, height: 800, surfaceWidth: 1000, surfaceHeight: 800 });
    expect(result).toEqual({ data: 'YQ==', width: 1000, height: 800, scale: 1 });
    expect(capture).toHaveBeenCalledWith({ format: 'jpeg', quality: 82, fromSurface: true, captureBeyondViewport: false, optimizeForSpeed: true });
    expect(close).toHaveBeenCalledOnce();
  });

  it('uses native pixels for a high-DPR crop and preserves its coordinate scale', async () => {
    const bitmap = { width: 2560, height: 1600, close: vi.fn() };
    const drawImage = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => bitmap));
    vi.stubGlobal('OffscreenCanvas', class {
      getContext() { return { drawImage }; }
      convertToBlob() { return Promise.resolve(new Blob(['encoded'])); }
    });
    const result = await captureViewportScreenshot(async () => ({ data: 'YQ==' }),
      { width: 1265, height: 800, surfaceWidth: 1280, surfaceHeight: 800 },
      { format: 'png', region: { x: 100, y: 200, width: 300, height: 200 }, maxLongEdge: 500 });
    expect(drawImage).toHaveBeenCalledWith(bitmap, 200, 400, 600, 400, 0, 0, 500, 333);
    expect(result).toMatchObject({ width: 500, height: 333, scale: 500 / 300 });
    expect(bitmap.close).toHaveBeenCalledOnce();
  });

  it('times out local OCR and tears down the worker instead of blocking screenshots indefinitely', async () => {
    vi.useFakeTimers();
    const api = {
      runtime: { getURL: value => value, getContexts: async () => [{}], sendMessage: () => new Promise(() => {}) },
      offscreen: { closeDocument: vi.fn(async () => {}) },
    };
    const result = recognizeScreenshot({ data: 'YQ==', width: 100, height: 100 }, 'png', api);
    await vi.runAllTimersAsync();
    await expect(result).resolves.toMatchObject({ status: 'error', message: 'Local OCR timed out', lines: [] });
    expect(api.offscreen.closeDocument).toHaveBeenCalledOnce();
  });
});
