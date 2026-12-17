/**
 * @vitest-environment jsdom
 */
import {
  createMirror,
  isCanvasBlockedInShadow,
  isCanvasMasked,
} from 'rrweb-snapshot';
import { mutationObserverCtor } from '@rrweb/utils';
import { vi } from 'vitest';
import { CanvasManager } from '../../src/record/observers/canvas/canvas-manager';
import type { CanvasOptions } from '../../src/types';

const { encoder, inlineWorker, realEncoder } = vi.hoisted(() => ({
  encoder: { encode: vi.fn(), forget: vi.fn(), reset: vi.fn() },
  inlineWorker: vi.fn(),
  realEncoder: { canvas: null as unknown },
}));
vi.mock('../../src/record/workers/frame-encoder', async (importActual) => {
  const actual = await importActual<
    typeof import('../../src/record/workers/frame-encoder')
  >();
  return {
    ...actual,
    FrameEncoder: function () {
      const { canvas } = realEncoder;
      return canvas ? new actual.FrameEncoder(canvas as never) : encoder;
    },
  };
});
vi.mock('rrweb-snapshot', async (importActual) => {
  const actual = await importActual<typeof import('rrweb-snapshot')>();
  return {
    ...actual,
    isCanvasBlockedInShadow: vi.fn(actual.isCanvasBlockedInShadow),
    isCanvasMasked: vi.fn(actual.isCanvasMasked),
  };
});
vi.mock(
  '../../src/record/workers/image-bitmap-data-url-worker?worker&inline',
  () => ({ default: inlineWorker }),
);

const FRAME = { status: 'frame', type: 'image/webp', base64: 'AA==' };
const bitmap = { close: vi.fn() };
const mirror = createMirror();
let rafs: FrameRequestCallback[];
let worker: Record<string, any>;
let mutationCb: ReturnType<typeof vi.fn>;
let statusCb: ReturnType<typeof vi.fn>;
let workerCb: ReturnType<typeof vi.fn>;
let manager: CanvasManager;
let nextId: number;

const addCanvas = (width = 100, height = 50, id = nextId++) => {
  const canvas = document.createElement('canvas');
  document.body.appendChild(Object.assign(canvas, { width, height }));
  if (id !== -1) mirror.add(canvas, { id } as never);
  return canvas;
};
const start = (
  canvasOptions?: CanvasOptions,
  sampling = 2,
  win: unknown = window,
) => {
  manager = new CanvasManager({
    recordCanvas: true,
    mutationCb,
    statusCb,
    workerCb,
    win: win as never,
    blockClass: 'rr-block',
    blockSelector: null,
    mirror,
    sampling,
    dataURLOptions: { maxDimension: 480 },
    canvasOptions,
  });
  vi.advanceTimersByTime(0);
};
const tick = async (...times: number[]) => {
  for (const time of times) {
    vi.setSystemTime(time);
    rafs.splice(0).forEach((cb) => cb(time));
    for (let i = 0; i < 50; i++) await Promise.resolve();
  }
};
const encodes = () =>
  worker.postMessage.mock.calls.filter(([m]) => m.kind === 'encode').length;
const reply = (data: object) => worker.onmessage({ data: { id: 1, ...data } });
const throwing = () => {
  throw new DOMException('', 'SecurityError');
};
const encodedIds = () =>
  worker.postMessage.mock.calls
    .filter(([m]) => m.kind === 'encode')
    .map(([m]) => m.id);
const statuses = () =>
  statusCb.mock.calls.map(
    ([p]) => `${p.id} ${p.reason ?? p.status} ${p.context} ${p.width}`,
  );
const sent = () =>
  statusCb.mock.calls.map(([p]) => `${p.id} ${p.reason ?? p.status}`);
const taint = (...tainted: HTMLCanvasElement[]) =>
  vi.mocked(createImageBitmap).mockImplementation(async (c) => {
    if (tainted.includes(c as HTMLCanvasElement)) throwing();
    return bitmap as never;
  });
const webgl = (
  canvas: HTMLCanvasElement,
  preserveDrawingBuffer: boolean,
  alpha?: boolean,
) => {
  const attrs = { preserveDrawingBuffer, alpha };
  const gl = { getContextAttributes: () => attrs };
  Object.assign(canvas, { __context: 'webgl', getContext: () => gl });
};
const drawArgs = (n: number) =>
  mutationCb.mock.calls[n][0].commands[1].args.slice(1);
const drawnPixels = () =>
  mutationCb.mock.calls.map(([m]) =>
    atob(m.commands[1].args[0].args[0].data[0].base64),
  );
const useRealEncoder = (labels: string[]) => {
  let pixels = '';
  let width = 1;
  realEncoder.canvas = {
    height: 1,
    get width() {
      return width;
    },
    set width(w: number) {
      [width, pixels] = [w, ''];
    },
    getContext: () => ({
      drawImage: (s) => (pixels = s.label),
      clearRect: () => (pixels = ''),
    }),
    convertToBlob: async () => {
      const data = new TextEncoder().encode(pixels);
      return { type: 'image/png', arrayBuffer: async () => data.buffer };
    },
  };
  vi.mocked(createImageBitmap).mockImplementation(
    async () => ({ label: labels.shift(), close: vi.fn() } as never),
  );
  inlineWorker.mockImplementation(function () {
    return {};
  });
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  [rafs, nextId] = [[], 1];
  vi.stubGlobal('requestAnimationFrame', (cb) => rafs.push(cb));
  vi.stubGlobal('cancelAnimationFrame', () => (rafs = []));
  vi.stubGlobal('createImageBitmap', vi.fn().mockResolvedValue(bitmap));
  encoder.encode.mockReset().mockImplementation(async (id, _, w, h) => {
    return { id, width: w, height: h, ...FRAME };
  });
  worker = { postMessage: vi.fn(), terminate: vi.fn() };
  inlineWorker.mockReset().mockImplementation(function () {
    return worker;
  });
  realEncoder.canvas = null;
  mutationCb = vi.fn();
  statusCb = vi.fn();
  workerCb = vi.fn();
  document.body.innerHTML = '';
  mirror.reset();
});
afterEach(() => {
  manager.reset();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('CanvasManager FPS observer', () => {
  it('uses the built-in worker and draws frames at backing size', async () => {
    addCanvas(2000, 1000);
    start();
    await tick(1000);
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ id: 1, bitmap, width: 2000, skipBlank: false }),
      [bitmap],
    );
    for (const [i, status] of ['unchanged', 'blank', 'error'].entries()) {
      reply({ status });
      await tick(1500 + 500 * i);
    }
    expect([encodes(), mutationCb.mock.calls.length]).toEqual([4, 0]);
    reply({ width: 2000, height: 1000, ...FRAME });
    expect(drawArgs(0)).toEqual([0, 0, 2000, 1000]);
  });

  it('keeps one picture in flight per canvas until the worker replies', async () => {
    addCanvas();
    start();
    await tick(1000, 1100, 1499, 3000, 5500, 6500, 12000);
    expect(encodes()).toBe(1);
    reply({ status: 'unchanged' });
    await tick(12500);
    expect(encodes()).toBe(2);
  });

  it('skips hidden tabs, then resumes', async () => {
    addCanvas();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    start();
    visibility.mockReturnValue('hidden');
    await tick(1000);
    expect(createImageBitmap).not.toHaveBeenCalled();
    visibility.mockReturnValue('visible');
    await tick(1100);
    expect(encodes()).toBe(1);
  });

  it('skips unserialized, empty, blocked, detached and failing canvases', async () => {
    addCanvas(100, 50, -1);
    addCanvas(0, 50);
    addCanvas(100, 0);
    addCanvas().className = 'rr-block';
    const first = addCanvas();
    const detached = addCanvas();
    vi.mocked(createImageBitmap).mockImplementationOnce(async () => {
      detached.remove();
      throw new Error();
    });
    start();
    await tick(1000, 1500);
    expect(vi.mocked(createImageBitmap).mock.calls).toEqual([[first], [first]]);
  });

  it('reads every canvas of a sample together and never overlaps ticks', async () => {
    addCanvas();
    addCanvas();
    const resolvers: ((b: unknown) => void)[] = [];
    vi.mocked(createImageBitmap).mockImplementation(
      () => new Promise((r) => resolvers.push(r)),
    );
    start({}, 8);
    await tick(1000, 2000);
    expect(createImageBitmap).toHaveBeenCalledTimes(2);
    resolvers.splice(0).forEach((r) => r(bitmap));
    await tick(2001);
    [1, 2].forEach((id) => reply({ id, status: 'unchanged' }));
    await tick(2002);
    expect(
      [createImageBitmap, worker.postMessage].map(
        (f) => vi.mocked(f).mock.calls.length,
      ),
    ).toEqual([4, 2]);
  });

  it('forgets removed canvases and resets on full snapshot', async () => {
    const canvas = addCanvas();
    start();
    await tick(1000);
    canvas.remove();
    await tick(1500);
    manager.onFullSnapshot();
    expect(worker.postMessage.mock.calls.slice(1)).toEqual([
      [{ kind: 'forget', id: 1 }],
      [{ kind: 'reset' }],
    ]);
  });

  it('forgets removed canvases on the main thread', async () => {
    const canvas = addCanvas();
    start({ workerFactory: throwing });
    await tick(1000);
    canvas.remove();
    await tick(2000);
    expect(encoder.forget).toHaveBeenCalledWith(1);
  });

  it.each([
    [throwing, 4, undefined, 2],
    [() => ({ onmessage: null }), 8, 3, 3],
    [() => undefined, 0.5, undefined, 1],
    [undefined, 4, 1, 2],
    [undefined, 4, 0, 2],
    [undefined, 4, -1, 2],
  ])('falls back to the main thread (%#)', async (f, fps, max, n) => {
    inlineWorker.mockImplementation(function () {
      return {};
    });
    addCanvas(800, 400);
    start({ workerFactory: f as never, fallbackMaxFps: max }, fps);
    for (let t = 1000; t <= 2000; t += 25) await tick(t);
    expect(encoder.encode).toHaveBeenCalledTimes(n);
    expect(bitmap.close).toHaveBeenCalledTimes(n);
    expect(drawArgs(0)).toEqual([0, 0, 800, 400]);
  });

  it('switches to the main thread when the worker fails to load', async () => {
    addCanvas();
    start({ workerFactory: () => worker as never });
    await tick(1000);
    worker.onerror();
    expect(worker.terminate).toHaveBeenCalled();
    await tick(2000);
    expect([encodes(), encoder.encode.mock.calls.length]).toEqual([1, 1]);
    manager.onFullSnapshot();
    expect(encoder.reset).toHaveBeenCalled();
  });

  it('waits initialSnapshotDelayMs, and stops cleanly', async () => {
    addCanvas();
    start({ initialSnapshotDelayMs: 1000 });
    expect(rafs).toHaveLength(0);
    vi.advanceTimersByTime(1000);
    await tick(1000);
    expect(encodes()).toBe(1);
    manager.reset();
    expect([rafs.length, worker.terminate.mock.calls.length]).toEqual([0, 1]);
    reply({ width: 1, height: 1, ...FRAME });
    expect(mutationCb).not.toHaveBeenCalled();
  });

  it('drops the reads of a tick stopped mid-way', async () => {
    addCanvas();
    addCanvas();
    const resolvers: ((b: unknown) => void)[] = [];
    vi.mocked(createImageBitmap).mockImplementation(
      () => new Promise((r) => resolvers.push(r)),
    );
    start();
    await tick(1000);
    manager.reset();
    resolvers.forEach((r) => r(bitmap));
    await tick(1001);
    expect([encodes(), bitmap.close.mock.calls.length]).toEqual([0, 2]);
  });

  it.each([undefined, 0, -1, 2.5, NaN, '3'])(
    'samples at most 5 canvases when maxCanvases is %s',
    async (maxCanvases) => {
      for (let i = 0; i < 6; i++) addCanvas();
      start({ maxCanvases: maxCanvases as never });
      await tick(1000);
      expect(encodedIds()).toEqual([1, 2, 3, 4, 5]);
    },
  );

  it('samples every canvas when maxCanvases is Infinity', async () => {
    for (let i = 0; i < 6; i++) addCanvas();
    start({ maxCanvases: Infinity });
    await tick(1000);
    expect(encodedIds()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(statusCb).not.toHaveBeenCalled();
  });

  it('reports canvases left out by maxCanvases once, and again after a full snapshot', async () => {
    for (let i = 0; i < 8; i++) addCanvas();
    start();
    await tick(1000, 1500, 2000);
    expect(statusCb.mock.calls[0][0]).toMatchObject({
      status: 'skipped',
      reason: 'limit',
    });
    expect(sent()).toEqual(['6 limit', '7 limit', '8 limit']);
    manager.onFullSnapshot();
    await tick(2500, 3000);
    expect(encodedIds()).toEqual([1, 2, 3, 4, 5]);
    expect(sent().slice(3)).toEqual(['6 limit', '7 limit', '8 limit']);
  });

  it('gives a tainted canvas slot to a canvas left out', async () => {
    const tainted = addCanvas();
    for (let i = 0; i < 5; i++) addCanvas();
    taint(tainted);
    start();
    await tick(1000, 1500);
    reply({ id: 6, width: 100, height: 50, ...FRAME });
    expect(encodedIds()).toEqual([2, 3, 4, 5, 6]);
    expect(createImageBitmap).toHaveBeenCalledTimes(6);
    expect(sent()).toEqual(['6 limit', '1 tainted', '6 readable']);
    expect(mutationCb.mock.calls[0][0].id).toBe(6);
  });

  it('gives a blank WebGL canvas slot to a canvas left out', async () => {
    webgl(addCanvas(), false);
    addCanvas();
    start({ maxCanvases: 1 });
    await tick(1000);
    reply({ status: 'blank' });
    await tick(1500);
    reply({ id: 2, width: 100, height: 50, ...FRAME });
    await tick(2000);
    expect(encodedIds()).toEqual([1, 2, 2]);
    expect(sent()).toEqual(['2 limit', '1 webgl-blank', '2 readable']);
  });

  it('keeps unreadable canvases out of slots across full snapshots', async () => {
    const tainted = addCanvas();
    addCanvas();
    taint(tainted);
    start({ maxCanvases: 1 });
    await tick(1000, 1500);
    reply({ id: 2, width: 100, height: 50, ...FRAME });
    for (const t of [2000, 2500]) {
      manager.onFullSnapshot();
      await tick(t);
      reply({ id: 2, status: 'unchanged' });
    }
    expect(vi.mocked(createImageBitmap).mock.calls.map(([c]) => c)).toEqual([
      tainted,
      ...Array(3).fill(document.body.lastChild),
    ]);
    expect(sent()).toEqual([
      '2 limit',
      '1 tainted',
      '2 readable',
      '1 tainted',
      '1 tainted',
    ]);
  });

  it('ignores a late reply for a canvas dropped at a full snapshot', async () => {
    const [first, second] = Array.from({ length: 3 }, () => addCanvas());
    start({ maxCanvases: 2 });
    await tick(1000);
    document.body.appendChild(first);
    manager.onFullSnapshot();
    reply({ id: 2, width: 100, height: 50, ...FRAME });
    await tick(1500);
    second.remove();
    await tick(2000);
    reply({ id: 1, width: 100, height: 50, ...FRAME });
    expect(encodedIds()).toEqual([1, 2, 2, 3]);
    expect(sent()).toEqual(['3 limit', '1 limit']);
    expect(mutationCb).not.toHaveBeenCalled();
  });

  it('gives a removed canvas slot to a canvas left out', async () => {
    const [first] = Array.from({ length: 3 }, () => addCanvas());
    start({ maxCanvases: 2 });
    await tick(1000);
    first.remove();
    await tick(1500);
    reply({ id: 3, width: 100, height: 50, ...FRAME });
    expect(encodedIds()).toEqual([1, 2, 3]);
    expect(sent()).toEqual(['3 limit', '3 readable']);
  });

  it('reports each canvas once when none is readable', async () => {
    taint(...Array.from({ length: 3 }, () => addCanvas()));
    start({ maxCanvases: 2 });
    await tick(1000, 1500, 2000, 2500);
    expect(createImageBitmap).toHaveBeenCalledTimes(3);
    expect(sent()).toEqual(['3 limit', '1 tainted', '2 tainted', '3 tainted']);
  });

  it('forgets the status of a removed tainted canvas', async () => {
    const tainted = addCanvas();
    addCanvas();
    taint(tainted);
    start();
    await tick(1000);
    tainted.remove();
    await tick(1500);
    taint();
    document.body.appendChild(tainted);
    await tick(2000);
    expect(createImageBitmap).toHaveBeenCalledWith(tainted);
    expect(createImageBitmap).toHaveBeenCalledTimes(3);
    expect(sent()).toEqual(['1 tainted']);
  });

  it('re-checks a tainted canvas with a spare slot after a full snapshot', async () => {
    const tainted = addCanvas();
    addCanvas();
    taint(tainted);
    start();
    await tick(1000);
    manager.onFullSnapshot();
    await tick(1500, 2000);
    expect(createImageBitmap).toHaveBeenCalledTimes(3);
    expect(sent()).toEqual(['1 tainted', '1 tainted']);
  });

  it('lets a blank WebGL canvas turn readable after a full snapshot', async () => {
    webgl(addCanvas(), false);
    start();
    await tick(1000);
    reply({ status: 'blank' });
    await tick(1500);
    reply({ width: 100, height: 50, ...FRAME });
    manager.onFullSnapshot();
    await tick(2000);
    reply({ width: 100, height: 50, ...FRAME });
    expect(sent()).toEqual(['1 webgl-blank', '1 readable']);
  });

  it('sends no status for left-out canvases once stopped', async () => {
    for (let i = 0; i < 3; i++) addCanvas();
    start({ maxCanvases: 1 });
    await tick(1000);
    manager.stop();
    manager.onFullSnapshot();
    await tick(2000);
    expect(sent()).toEqual(['2 limit', '3 limit']);
  });

  it('keeps sampled canvases in their slot and frees removed ones', async () => {
    const canvases = Array.from({ length: 3 }, () => addCanvas());
    start({ maxCanvases: 2 });
    await tick(1000);
    document.body.prepend(addCanvas(10, 10, 9));
    canvases[0].remove();
    for (const id of [1, 2]) reply({ id, status: 'unchanged' });
    await tick(1500);
    expect(encodedIds()).toEqual([1, 2, 2, 9]);
  });

  it('reports a status once per change, and again after a full snapshot', async () => {
    const canvas = addCanvas();
    start();
    for (let t = 1000; t <= 3000; t += 500) {
      await tick(t);
      reply({ status: 'error', reason: 'tainted' });
    }
    expect([encodes(), statuses()]).toEqual([1, ['1 tainted unknown 100']]);
    Object.assign(canvas, { __context: '2d' });
    manager.onFullSnapshot();
    await tick(3500);
    reply({ status: 'error', reason: 'tainted' });
    manager.onFullSnapshot();
    await tick(4000);
    reply({ width: 100, height: 50, ...FRAME });
    expect(statuses().slice(1)).toEqual([
      '1 tainted 2d 100',
      '1 readable 2d 100',
    ]);
  });

  it('keeps the read-time decision: a blank read taken before the canvas is tagged is not webgl-blank', async () => {
    const canvas = addCanvas();
    start();
    await tick(1000);
    webgl(canvas, false);
    reply({ status: 'blank' });
    expect(statuses()).toEqual([]);
  });

  it('reports blank WebGL canvases without preserveDrawingBuffer only', async () => {
    webgl(addCanvas(), false);
    webgl(addCanvas(), true);
    addCanvas();
    start();
    await tick(1000);
    for (const id of [1, 2, 3]) reply({ id, status: 'blank' });
    await tick(1500);
    for (const id of [1, 2, 3]) reply({ id, status: 'unchanged' });
    expect(statuses()).toEqual(['1 webgl-blank webgl 100']);
  });

  it.each([
    [false, false, true],
    [false, true, false],
    [false, undefined, false],
    [true, false, false],
  ])(
    'preserveDrawingBuffer %s, alpha %s: asks for opaque blanks %s',
    async (preserve, alpha, opaque) => {
      webgl(addCanvas(), preserve, alpha);
      start();
      await tick(1000);
      expect(worker.postMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'encode',
          skipBlank: !preserve,
          opaque,
        }),
        [bitmap],
      );
      inlineWorker.mockImplementation(function () {
        return {};
      });
      webgl(addCanvas(), preserve, alpha);
      start();
      await tick(2000);
      expect(encoder.encode.mock.calls[0].slice(5)).toEqual([
        !preserve,
        Infinity,
        opaque,
      ]);
    },
  );

  it('never draws blank replies and keeps unreadable WebGL until the next full snapshot', async () => {
    webgl(addCanvas(), false);
    start();
    let t = 1000;
    for (const status of ['blank', 'blank', 'frame', 'blank', 'blank']) {
      await tick((t += 500));
      reply({ width: 100, height: 50, ...FRAME, status });
    }
    expect(worker.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'encode', skipBlank: true }),
      [bitmap],
    );
    expect(mutationCb).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['1 webgl-blank webgl 100']);
  });

  it.each([
    ['unreadable', ['', '', 'a', '', 'a', 'b'], ['a', 'b'], ['webgl-blank']],
    ['unreadable', ['a', '', '', 'a', 'b'], ['a', 'b'], ['webgl-blank']],
    ['unreadable', ['', '', ''], [], ['webgl-blank']],
    ['readable', ['a', '', 'a', '', 'b'], ['a', '', 'a', '', 'b'], []],
    ['readable', ['', '', 'a'], ['a'], []],
    ['2d', ['a', '', 'a', '', 'b'], ['a', '', 'a', '', 'b'], []],
    ['2d', ['', '', 'a'], ['a'], []],
  ])(
    'main thread: %s canvas samples %j draw %j and report %j',
    async (kind, labels, drawn, reasons) => {
      useRealEncoder([...labels]);
      const canvas = addCanvas();
      if (kind !== '2d') webgl(canvas, kind === 'readable');
      start();
      for (let i = 0; i < labels.length; i++) await tick(1000 * (i + 1));
      expect(encoder.encode).not.toHaveBeenCalled();
      expect(createImageBitmap).toHaveBeenCalledTimes(labels.length);
      expect(drawnPixels()).toEqual(drawn);
      expect(statuses()).toEqual(reasons.map((r) => `1 ${r} webgl 100`));
    },
  );

  it('stops sampling and reporting, and can be stopped twice', async () => {
    addCanvas();
    start();
    await tick(1000);
    manager.reset();
    manager.reset();
    manager.onFullSnapshot();
    reply({ status: 'error', reason: 'tainted' });
    await tick(2000, 9000);
    expect([encodes(), statuses()]).toEqual([1, []]);
    expect(worker.postMessage).not.toHaveBeenCalledWith({ kind: 'reset' });
  });
});

describe('CanvasManager worker replies', () => {
  const VALID = { ...FRAME, width: 100, height: 50 };
  const without = (key: string) => {
    const data: Record<string, unknown> = { ...VALID };
    delete data[key];
    return data;
  };
  const startEncoding = async () => {
    addCanvas();
    start();
    await tick(1000);
  };
  const recordsNextValidReply = async (at: number) => {
    await tick(at);
    reply(VALID);
    expect(mutationCb).toHaveBeenCalledTimes(1);
    expect(drawArgs(0)).toEqual([0, 0, 100, 50]);
  };

  it('records a valid reply with only the checked fields', async () => {
    await startEncoding();
    reply({ ...VALID, extra: 'x', commands: [] });
    expect(drawArgs(0)).toEqual([0, 0, 100, 50]);
    expect(JSON.stringify(mutationCb.mock.calls)).not.toContain('extra');
  });

  it.each([
    ['gif type', { ...VALID, type: 'image/gif' }],
    ['html type', { ...VALID, type: 'text/html' }],
    ['upper-case type', { ...VALID, type: 'IMAGE/WEBP' }],
    ['number type', { ...VALID, type: 5 }],
    ['missing type', without('type')],
    ['number base64', { ...VALID, base64: 5 }],
    ['array base64', { ...VALID, base64: ['AA=='] }],
    ['missing base64', without('base64')],
    ['other width', { ...VALID, width: 99 }],
    ['string width', { ...VALID, width: '100' }],
    ['NaN width', { ...VALID, width: NaN }],
    ['negative width', { ...VALID, width: -100 }],
    ['float width', { ...VALID, width: 100.5 }],
    ['huge width', { ...VALID, width: 1e9 }],
    ['missing width', without('width')],
    ['other height', { ...VALID, height: 51 }],
    ['string height', { ...VALID, height: '50' }],
    ['NaN height', { ...VALID, height: NaN }],
    ['negative height', { ...VALID, height: -50 }],
    ['float height', { ...VALID, height: 49.9 }],
    ['huge height', { ...VALID, height: Infinity }],
    ['missing height', without('height')],
  ])('drops a reply with %s and frees the slot', async (_, data) => {
    await startEncoding();
    reply(data);
    expect([mutationCb.mock.calls, sent()]).toEqual([[], ['1 encode-error']]);
    await tick(1500);
    expect(encodes()).toBe(2);
    await recordsNextValidReply(2000);
    expect(sent()).toEqual(['1 encode-error', '1 readable']);
  });

  it.each([
    ['unknown id', { ...VALID, id: 2 }],
    ['string id', { ...VALID, id: '1' }],
    ['NaN id', { ...VALID, id: NaN }],
    ['missing id', { ...VALID, id: undefined }],
  ])('drops a reply with %s and keeps the canvas slot', async (_, data) => {
    await startEncoding();
    reply(data);
    expect([mutationCb.mock.calls, statuses()]).toEqual([[], []]);
    await tick(1500);
    expect(encodes()).toBe(1);
    reply(VALID);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('drops a second reply to one request', async () => {
    await startEncoding();
    reply(VALID);
    reply({ ...VALID, width: 120 });
    expect(mutationCb).toHaveBeenCalledTimes(1);
    expect([drawArgs(0), statuses()]).toEqual([[0, 0, 100, 50], []]);
  });

  it('reports error replies with an unknown reason as encode-error', async () => {
    await startEncoding();
    reply({ status: 'error', reason: 'limit' });
    await tick(1500);
    reply({ status: 'error', reason: 'webgl-blank' });
    expect(sent()).toEqual(['1 encode-error']);
    await recordsNextValidReply(2000);
  });

  it('a bad frame does not report a tainted canvas readable', async () => {
    await startEncoding();
    reply({ status: 'error', reason: 'tainted' });
    manager.onFullSnapshot();
    await tick(1500);
    reply({ ...VALID, type: 'text/html' });
    expect(sent()).toEqual(['1 tainted', '1 encode-error']);
  });

  it('reads each reply field once', async () => {
    await startEncoding();
    let reads = 0;
    worker.onmessage({
      data: {
        ...VALID,
        get id() {
          return ++reads === 1 ? 1 : 2;
        },
      },
    });
    expect(mutationCb.mock.calls.map(([m]) => m.id)).toEqual([1]);
  });

  it('ignores replies that are not objects', async () => {
    await startEncoding();
    for (const data of [null, undefined, 'x', 5])
      expect(() => worker.onmessage({ data })).not.toThrow();
    expect(mutationCb).not.toHaveBeenCalled();
    reply(VALID);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('reads no fields from a __proto__ key', async () => {
    await startEncoding();
    worker.onmessage({
      data: JSON.parse(
        `{"id":1,"status":"frame","__proto__":${JSON.stringify(VALID)}}`,
      ),
    });
    expect(mutationCb).not.toHaveBeenCalled();
    expect(({} as Record<string, unknown>).base64).toBeUndefined();
    await recordsNextValidReply(1500);
  });

  it('waits for a pending reply when a canvas comes back at a new size', async () => {
    const canvas = addCanvas();
    start();
    await tick(1000);
    canvas.width = 0;
    await tick(1500);
    canvas.width = 101;
    await tick(2000);
    expect(encodes()).toBe(1);
    reply(VALID);
    await tick(2500);
    reply({ ...VALID, width: 101 });
    expect(sent()).toEqual([]);
    expect(mutationCb).toHaveBeenCalledTimes(1);
    expect(drawArgs(0)).toEqual([0, 0, 101, 50]);
  });

  it('drops a reply that lands while its canvas is left out', async () => {
    const canvas = addCanvas();
    addCanvas();
    start({ maxCanvases: 1 });
    await tick(1000);
    canvas.width = 0;
    await tick(1500);
    canvas.width = 100;
    await tick(2000);
    reply(VALID);
    expect([mutationCb.mock.calls, sent()]).toEqual([
      [],
      ['2 limit', '1 limit'],
    ]);
  });

  it('drops stale replies for removed canvases and after stop', async () => {
    const canvas = addCanvas();
    addCanvas();
    start();
    await tick(1000);
    canvas.remove();
    await tick(1500);
    reply(VALID);
    expect(mutationCb).not.toHaveBeenCalled();
    manager.stop();
    reply({ ...VALID, id: 2 });
    expect([mutationCb.mock.calls, statuses()]).toEqual([[], []]);
  });

  it('ignores a bad reply in flight at a full snapshot', async () => {
    await startEncoding();
    manager.onFullSnapshot();
    reply({ ...VALID, type: 'text/html' });
    expect([mutationCb.mock.calls, sent()]).toEqual([[], []]);
  });

  it('keeps recording valid replies after many bad ones', async () => {
    await startEncoding();
    for (let i = 1; i <= 50; i++) {
      reply({ ...VALID, width: i });
      worker.onmessage({ data: { ...VALID, id: i + 1 } });
      await tick(1000 + 500 * i);
    }
    expect([encodes(), mutationCb.mock.calls.length]).toEqual([51, 0]);
    reply(VALID);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });
});

describe('CanvasManager worker timeout', () => {
  const VALID = { ...FRAME, width: 100, height: 50 };
  const startEncoding = async (canvasOptions?: CanvasOptions) => {
    addCanvas();
    start(canvasOptions);
    await tick(1000);
  };
  const seqs = () =>
    worker.postMessage.mock.calls
      .filter(([m]) => m.kind === 'encode')
      .map(([m]) => m.seq);
  const answer = (n: number, data: object = VALID) =>
    reply({ ...data, seq: seqs()[n] });

  it('frees a canvas with no reply after 5 s, reports once, and samples it again', async () => {
    await startEncoding();
    vi.advanceTimersByTime(4999);
    await tick(1500);
    expect([encodes(), sent()]).toEqual([1, []]);
    vi.advanceTimersByTime(1);
    expect(sent()).toEqual(['1 encode-error']);
    await tick(2000);
    expect(encodes()).toBe(2);
    vi.advanceTimersByTime(5000);
    await tick(2500);
    expect([encodes(), sent(), mutationCb.mock.calls]).toEqual([
      3,
      ['1 encode-error'],
      [],
    ]);
  });

  it('drops the late reply and records the next one', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    await tick(1500);
    answer(0);
    expect([mutationCb.mock.calls, sent()]).toEqual([[], ['1 encode-error']]);
    answer(1);
    expect(drawArgs(0)).toEqual([0, 0, 100, 50]);
    expect(sent()).toEqual(['1 encode-error', '1 readable']);
  });

  it('drops a late reply that lands before the next sample', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    answer(0, { status: 'error', reason: 'tainted' });
    answer(0);
    await tick(1500);
    expect([encodes(), mutationCb.mock.calls, sent()]).toEqual([
      2,
      [],
      ['1 encode-error'],
    ]);
    answer(1);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('records the current reply when earlier requests never come back', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    await tick(1500);
    vi.advanceTimersByTime(5000);
    await tick(2000);
    answer(2);
    answer(0);
    answer(1);
    expect([seqs(), mutationCb.mock.calls.length]).toEqual([[1, 2, 3], 1]);
  });

  it('drops a reply with another request seq and keeps waiting', async () => {
    await startEncoding();
    reply({ ...VALID, seq: 99 });
    await tick(1500);
    expect([encodes(), mutationCb.mock.calls, sent()]).toEqual([1, [], []]);
    answer(0);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('tells the worker to forget a canvas that timed out', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    await tick(1500);
    expect(worker.postMessage.mock.calls.map(([m]) => m.kind)).toEqual([
      'encode',
      'forget',
      'encode',
    ]);
    expect(worker.postMessage.mock.calls[1][0]).toEqual({
      kind: 'forget',
      id: 1,
    });
  });

  it('switches to the main thread after 3 timeouts in a row', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    await tick(1500);
    vi.advanceTimersByTime(5000);
    reply({ ...VALID, seq: 99 });
    reply({ ...VALID, id: 7 });
    await tick(2000);
    expect(worker.terminate).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect([worker.terminate.mock.calls.length, vi.getTimerCount()]).toEqual([
      1, 1,
    ]);
    await tick(3000);
    expect([encodes(), encoder.encode.mock.calls.length]).toEqual([3, 1]);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('counts at most one timeout per sampling round', async () => {
    addCanvas();
    addCanvas();
    addCanvas();
    start();
    await tick(1000);
    vi.advanceTimersByTime(5000);
    await tick(1500);
    vi.advanceTimersByTime(5000);
    expect([worker.terminate.mock.calls.length, encodes()]).toEqual([0, 6]);
  });

  it('keeps the worker when it replies in time between timeouts', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    await tick(1500);
    vi.advanceTimersByTime(5000);
    await tick(2000);
    answer(2);
    await tick(2500);
    vi.advanceTimersByTime(5000);
    expect([worker.terminate.mock.calls.length, encodes()]).toEqual([0, 4]);
  });

  it('takes a reply without seq as the answer to the current request', async () => {
    await startEncoding();
    vi.advanceTimersByTime(5000);
    reply(VALID);
    expect(mutationCb).not.toHaveBeenCalled();
    await tick(1500);
    reply(VALID);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('times out each canvas on its own', async () => {
    addCanvas();
    addCanvas();
    start();
    await tick(1000);
    reply({ ...VALID, id: 2 });
    vi.advanceTimersByTime(5000);
    expect(sent()).toEqual(['1 encode-error']);
    await tick(1500);
    expect(encodedIds()).toEqual([1, 2, 1, 2]);
  });

  it('clears the timer when the reply arrives in time', async () => {
    await startEncoding();
    const timers = vi.getTimerCount();
    reply(VALID);
    expect(vi.getTimerCount()).toBe(timers - 1);
    vi.advanceTimersByTime(10000);
    await tick(1500);
    reply(VALID);
    expect([sent(), mutationCb.mock.calls.length]).toEqual([[], 2]);
  });

  it('frees a request in flight at a full snapshot without a status', async () => {
    await startEncoding();
    manager.onFullSnapshot();
    vi.advanceTimersByTime(5000);
    await tick(1500);
    expect([encodes(), sent()]).toEqual([2, []]);
    answer(0);
    expect(mutationCb).not.toHaveBeenCalled();
    answer(1);
    expect(mutationCb).toHaveBeenCalledTimes(1);
  });

  it('frees a removed canvas without a status', async () => {
    const canvas = addCanvas();
    start();
    await tick(1000);
    canvas.remove();
    await tick(1500);
    vi.advanceTimersByTime(5000);
    document.body.appendChild(canvas);
    await tick(2000);
    expect([encodedIds(), sent()]).toEqual([[1, 1], []]);
  });

  it('clears timers when switching to the main thread', async () => {
    start({ workerFactory: () => worker as never });
    const timers = vi.getTimerCount();
    addCanvas();
    await tick(1000);
    expect(vi.getTimerCount()).toBe(timers + 1);
    worker.onerror();
    expect(vi.getTimerCount()).toBe(timers);
    await tick(2000);
    reply(VALID);
    expect([
      encoder.encode.mock.calls.length,
      mutationCb.mock.calls.length,
    ]).toEqual([1, 1]);
    vi.advanceTimersByTime(5000);
    expect(sent()).toEqual([]);
  });

  it.each(['stop', 'reset'] as const)(
    'leaves no timers after %s',
    async (method) => {
      await startEncoding();
      manager[method]();
      expect(vi.getTimerCount()).toBe(0);
      reply(VALID);
      expect([mutationCb.mock.calls, sent()]).toEqual([[], []]);
    },
  );

  it('drops frames longer than maxFrameBytes', async () => {
    await startEncoding({ maxFrameBytes: 8 });
    reply({ ...VALID, base64: 'AAAAAAA=' });
    await tick(1500);
    reply({ ...VALID, base64: 'AAAAAAAAAAA=' });
    expect([mutationCb.mock.calls.length, sent()]).toEqual([
      1,
      ['1 encode-error'],
    ]);
    await tick(2000);
    expect(encodes()).toBe(3);
  });

  it('reports frames over maxFrameBytes once until the next full snapshot', async () => {
    await startEncoding({ maxFrameBytes: 8 });
    const big = { ...VALID, base64: 'AAAAAAAAAAA=' };
    reply(big);
    await tick(1500);
    reply(VALID);
    await tick(2000);
    reply(big);
    expect(sent()).toEqual(['1 encode-error', '1 readable']);
    manager.onFullSnapshot();
    reply(big);
    await tick(2500);
    reply(big);
    expect(sent()).toEqual(['1 encode-error', '1 readable', '1 encode-error']);
  });

  it.each([undefined, 0, -1, NaN, '4'])(
    'keeps frames of any length when maxFrameBytes is %s',
    async (maxFrameBytes) => {
      await startEncoding({ maxFrameBytes: maxFrameBytes as never });
      reply({ ...VALID, base64: 'A'.repeat(100000) });
      expect([mutationCb.mock.calls.length, sent()]).toEqual([1, []]);
    },
  );

  it('applies maxFrameBytes on the main thread', async () => {
    encoder.encode.mockImplementation(async (id, _, w, h) => {
      return { id, width: w, height: h, ...FRAME, base64: 'AAAAAAA=' };
    });
    await startEncoding({ workerFactory: throwing, maxFrameBytes: 4 });
    expect([mutationCb.mock.calls, sent()]).toEqual([[], ['1 encode-error']]);
  });
});

describe('CanvasManager slot checks', () => {
  const host = (html: string) => {
    const el = document.body.appendChild(document.createElement('div'));
    el.attachShadow({ mode: 'open' }).innerHTML = html;
    return el;
  };
  const slot = (className = '') =>
    host(`<div class="${className}"><slot></slot></div>`);
  const addTo = (parent: Node) => parent.appendChild(addCanvas());
  const ids = (calls: unknown[][]) =>
    calls.map(([c]) => mirror.getId(c as HTMLCanvasElement));
  const reads = () => ids(vi.mocked(createImageBitmap).mock.calls);
  const trace: string[] = [];
  const step = async (t: number) => {
    vi.mocked(createImageBitmap).mockClear();
    statusCb.mockClear();
    await tick(t);
    trace.push(`${reads()} | ${sent()}`);
  };
  beforeEach(() => (trace.length = 0));

  it('checks only canvases that hold or take a slot once their status is sent', async () => {
    const plain = slot();
    for (let i = 0; i < 8; i++) addTo(plain);
    const masked = slot('mask');
    addTo(masked);
    addTo(masked);
    start({ maxCanvases: 3, maskSelector: '.mask', workerFactory: throwing });
    const checks: number[][] = [];
    for (const t of [1000, 2000, 3000]) {
      if (t === 3000) manager.onFullSnapshot();
      vi.mocked(isCanvasBlockedInShadow).mockClear();
      vi.mocked(isCanvasMasked).mockClear();
      await step(t);
      checks.push(ids(vi.mocked(isCanvasBlockedInShadow).mock.calls));
      expect(ids(vi.mocked(isCanvasMasked).mock.calls)).toEqual(checks.at(-1));
    }
    const all = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(checks).toEqual([all, [1, 2, 3], all]);
    const limits = '4 limit,5 limit,6 limit,7 limit,8 limit';
    expect(trace).toEqual([
      `1,2,3 | ${limits}`,
      '1,2,3 | ',
      `1,2,3 | ${limits}`,
    ]);
  });

  const walked = async (t: number) => {
    vi.mocked(isCanvasBlockedInShadow).mockClear();
    await step(t);
    return ids(
      vi
        .mocked(isCanvasBlockedInShadow)
        .mock.calls.filter(([el]) => el instanceof HTMLCanvasElement),
    );
  };
  const nestedBlocked = () => {
    const outer = host('<div><slot></slot></div>');
    const inner = outer.shadowRoot!.firstElementChild!.attachShadow({
      mode: 'open',
    });
    inner.innerHTML = '<p class="rr-block"><slot></slot></p>';
    return [outer, inner.firstElementChild!] as const;
  };
  const wrapper = (className: string) =>
    Object.assign(document.body.appendChild(document.createElement('div')), {
      className,
    });

  it('walks hidden left-out canvases once until the DOM changes or a full snapshot', async () => {
    addCanvas();
    addTo(slot('rr-block'));
    addTo(slot('mask'));
    addTo(wrapper('mask'));
    addTo(nestedBlocked()[0]);
    addCanvas();
    start({ maxCanvases: 1, maskSelector: '.mask', workerFactory: throwing });
    const walks = [await walked(1000), await walked(2000), await walked(3000)];
    manager.onFullSnapshot();
    walks.push(await walked(4000));
    document.body.appendChild(document.createElement('p'));
    await Promise.resolve();
    walks.push(await walked(5000));
    document.body.appendChild(document.createElement('slot'));
    await Promise.resolve();
    walks.push(await walked(6000), await walked(7000));
    const all = [1, 2, 3, 4, 5, 6];
    expect(walks).toEqual([all, [1], [1], all, [1], [1, 2, 3, 4, 5], [1]]);
    expect(trace).toEqual([
      '1 | 6 limit',
      '1 | ',
      '1 | ',
      '1 | 6 limit',
      '1 | ',
      '1 | ',
      '1 | ',
    ]);
  });

  it.each<[string, () => () => unknown]>([
    [
      'mask class removed from a light wrapper',
      () => {
        const wrap = wrapper('mask');
        addTo(wrap);
        return () => (wrap.className = '');
      },
    ],
    [
      'block class removed inside the shadow root',
      () => {
        const blocked = slot('rr-block');
        addTo(blocked);
        return () => (blocked.shadowRoot!.firstElementChild!.className = '');
      },
    ],
    [
      'block class removed in a nested shadow root',
      () => {
        const [outer, p] = nestedBlocked();
        addTo(outer);
        return () => (p.className = '');
      },
    ],
    [
      'blocked slot replaced inside the shadow root',
      () => {
        const blocked = slot('rr-block');
        addTo(blocked);
        return () => (blocked.shadowRoot!.innerHTML = '<slot></slot>');
      },
    ],
    [
      'canvas assigned to an open slot',
      () => {
        const moving = host(
          '<slot name="open"></slot><div class="rr-block"><slot name="hidden"></slot></div>',
        );
        const canvas = Object.assign(addTo(moving), { slot: 'hidden' });
        return () => (canvas.slot = 'open');
      },
    ],
    [
      'blocked slot removed before an open one',
      () => {
        const shadow = host(
          '<div class="rr-block"><slot></slot></div><slot></slot>',
        ).shadowRoot!;
        addTo(shadow.host);
        return () => shadow.firstElementChild!.remove();
      },
    ],
    [
      'open slot renamed to the blocked slot name',
      () => {
        const shadow = host(
          '<slot name="b"></slot><div class="rr-block"><slot name="a"></slot></div>',
        ).shadowRoot!;
        Object.assign(addTo(shadow.host), { slot: 'a' });
        return () => shadow.firstElementChild!.setAttribute('name', 'a');
      },
    ],
    [
      'id of a masked ancestor changed',
      () => {
        const wrap = wrapper('');
        wrap.id = 'm';
        addTo(wrap);
        return () => (wrap.id = 'n');
      },
    ],
    [
      'canvas moved out',
      () => {
        const canvas = addTo(slot('rr-block'));
        return () => document.body.appendChild(canvas);
      },
    ],
  ])('sends limit on the next tick when %s', async (_, hide) => {
    addCanvas();
    const show = hide();
    start({
      maxCanvases: 1,
      maskSelector: '.mask, #m canvas',
      workerFactory: throwing,
    });
    const walks = [await walked(1000), await walked(2000)];
    show();
    await Promise.resolve();
    walks.push(await walked(3000));
    expect(walks).toEqual([[1, 2], [1], [1, 2]]);
    expect(trace).toEqual(['1 | ', '1 | ', '1 | 2 limit']);
  });

  const set = (name: string) => (el: Element) => el.setAttribute(name, 'x');
  const append = (html: string) => (el: Element) =>
    el.insertAdjacentHTML('beforeend', html);
  it.each<[string, string, (el: Element) => unknown, number[]]>([
    ['.mask', 'style change', set('style'), [1]],
    ['.mask', 'data-x change', set('data-x'), [1]],
    [':is(.mask)', 'style change', set('style'), [1, 2]],
    ['[data-x], .mask', 'data-x change', set('data-x'), [1, 2]],
    ['[ DATA-X ], .mask', 'data-x change', set('data-x'), [1, 2]],
    ['[*|data-x], .mask', 'data-x change', set('data-x'), [1, 2]],
    ['[data\\-x], .mask', 'data-x change', set('data-x'), [1, 2]],
    ['[data-x="x"], .mask', 'data-x change', set('data-x'), [1, 2]],
    [
      '.mask',
      'class change off its path',
      (el) => el.previousElementSibling!.classList.add('x'),
      [1],
    ],
    ['.mask', 'p added', append('<p>a</p>'), [1]],
    ['.mask, .x ~ p', 'p added', append('<p>a</p>'), [1, 2]],
    ['.mask, .x + p', 'p added', append('<p>a</p>'), [1, 2]],
    ['.mask', 'slot added', append('<slot></slot>'), [1, 2]],
    [
      '.mask',
      'div with a slot added',
      append('<div><slot></slot></div>'),
      [1, 2],
    ],
    ['.mask', 'iframe added', append('<iframe></iframe>'), [1, 2]],
  ])('mask selector %s, %s', async (maskSelector, _, change, expected) => {
    addCanvas();
    const wrap = wrapper('mask');
    addTo(wrap);
    start({ maxCanvases: 1, maskSelector, workerFactory: throwing });
    const walks = [await walked(1000), await walked(2000)];
    change(wrap);
    walks.push(await walked(3000));
    expect(walks).toEqual([[1, 2], [1], expected]);
    expect(trace).toEqual(['1 | ', '1 | ', '1 | ']);
  });

  it('re-walks a hidden canvas after 2 s with no DOM change', async () => {
    addCanvas();
    addCanvas();
    addCanvas();
    const real = vi.mocked(isCanvasMasked).getMockImplementation()!;
    const masked = [2, 3];
    vi.mocked(isCanvasMasked).mockImplementation((c) =>
      masked.includes(mirror.getId(c)),
    );
    start({ maxCanvases: 1, maskSelector: '.mask', workerFactory: throwing });
    const walks = [await walked(1000), await walked(2000)];
    masked.shift();
    walks.push(await walked(3000), await walked(4000), await walked(5000));
    vi.mocked(isCanvasMasked).mockImplementation(real);
    expect(walks).toEqual([[1, 2, 3], [1], [1], [1, 2, 3], [1]]);
    expect(trace).toEqual(['1 | ', '1 | ', '1 | ', '1 | 2 limit', '1 | ']);
  });

  it('never gives a free slot to a hidden canvas it skips', async () => {
    const first = addCanvas();
    addTo(slot('rr-block'));
    taint(first);
    start({ maxCanvases: 1, workerFactory: throwing });
    const walks = [await walked(1000), await walked(2000)];
    expect(walks).toEqual([[1, 2], [1]]);
    expect(trace).toEqual(['1 | 1 tainted', ' | ']);
  });

  it('stops following roots and elements a hidden canvas left', async () => {
    const [from, to] = [slot('rr-block'), slot('rr-block')];
    addCanvas();
    const canvas = addTo(from);
    start({ maxCanvases: 1, workerFactory: throwing });
    await walked(1000);
    to.appendChild(canvas);
    await walked(2000);
    from.shadowRoot!.firstElementChild!.className = 'other';
    const walks = [await walked(3000)];
    manager.onFullSnapshot();
    await walked(4000);
    from.shadowRoot!.append(document.createElement('slot'));
    walks.push(await walked(5000));
    to.shadowRoot!.firstElementChild!.className = 'other';
    walks.push(await walked(6000));
    expect(walks).toEqual([[1], [1], [1, 2]]);
    expect(trace.slice(5)).toEqual(['1 | 2 limit']);
  });

  it('stops watching hidden canvases on stop', async () => {
    const { prototype } = mutationObserverCtor()[0];
    const observe = vi.spyOn(prototype, 'observe');
    const disconnect = vi.spyOn(prototype, 'disconnect');
    addCanvas();
    addTo(slot('rr-block'));
    start({ maxCanvases: 1, workerFactory: throwing });
    await walked(1000);
    expect(observe).toHaveBeenCalled();
    disconnect.mockClear();
    manager.reset();
    expect(disconnect).toHaveBeenCalled();
    observe.mockRestore();
    disconnect.mockRestore();
  });

  it('samples and reports a mixed page as before', async () => {
    const blocked = slot('rr-block');
    const mask = document.body.appendChild(document.createElement('div'));
    mask.className = 'mask';
    const nested = host('<div><slot></slot></div>');
    nested.shadowRoot!.firstElementChild!.attachShadow({
      mode: 'open',
    }).innerHTML = '<p class="rr-block"><slot></slot></p>';
    const moving = host(
      '<slot name="open"></slot><div class="rr-block"><slot name="hidden"></slot></div>',
    );
    const first = addCanvas();
    addCanvas().className = 'rr-block';
    addTo(mask);
    addTo(slot());
    addTo(blocked);
    addTo(slot('mask'));
    addTo(nested);
    addTo(host('<div></div>').shadowRoot!);
    const [ten, eleven] = [addCanvas(), addCanvas(), addCanvas()].slice(1);
    const twelve = Object.assign(addTo(moving), { slot: 'open' });
    start({ maxCanvases: 3, maskSelector: '.mask', workerFactory: throwing });
    await step(1000);
    blocked.appendChild(first);
    await step(2000);
    twelve.slot = 'hidden';
    ten.remove();
    eleven.remove();
    await step(3000);
    twelve.slot = 'open';
    await step(4000);
    document.body.appendChild(first);
    await step(5000);
    manager.onFullSnapshot();
    await step(6000);
    expect(trace).toEqual([
      '12,1,4 | 9 limit,10 limit,11 limit',
      '12,4,9 | 9 readable',
      '4,9 | ',
      '4,9,12 | ',
      '4,9,12 | 1 limit',
      '12,4,9 | 1 limit',
    ]);
  });

  it('sends limit once for a left-out canvas that moves into a blocked slot and back', async () => {
    const blocked = slot('rr-block');
    const left = [addCanvas(), addCanvas()][1];
    start({ maxCanvases: 1, workerFactory: throwing });
    await step(1000);
    blocked.appendChild(left);
    await step(2000);
    document.body.appendChild(left);
    await step(3000);
    expect(trace).toEqual(['1 | 2 limit', '1 | ', '1 | ']);
  });

  it('never reads a left-out canvas that moved into a blocked slot when a slot frees', async () => {
    const blocked = slot('rr-block');
    const [first, left] = [addCanvas(), addCanvas()];
    start({ maxCanvases: 1, workerFactory: throwing });
    await step(1000);
    blocked.appendChild(left);
    first.remove();
    await step(2000);
    expect(trace).toEqual(['1 | 2 limit', ' | ']);
  });

  it('forgets the tainted status of a left-out canvas in a blocked slot', async () => {
    const blocked = slot('rr-block');
    const tainted = [addCanvas(), addCanvas()][0];
    taint(tainted);
    start({ maxCanvases: 1, workerFactory: throwing });
    await step(1000);
    await step(2000);
    blocked.appendChild(tainted);
    await step(3000);
    document.body.prepend(tainted);
    await step(4000);
    manager.onFullSnapshot();
    await step(5000);
    expect(trace).toEqual([
      '1 | 2 limit,1 tainted',
      '2 | 2 readable',
      '2 | ',
      '2 | 1 limit',
      '1 | 2 limit,1 tainted',
    ]);
  });

  it.each([
    ['mask', [' | ', ' | ']],
    ['', ['1 | 2 limit,3 limit', '1 | ']],
  ])(
    'iframe recorder in a div with class "%s"',
    async (className, expected) => {
      const wrap = document.body.appendChild(document.createElement('div'));
      wrap.className = className;
      const frame = wrap.appendChild(document.createElement('iframe'));
      for (let i = 0; i < 3; i++) addTo(frame.contentDocument!.body);
      start(
        { maxCanvases: 1, maskSelector: '.mask', workerFactory: throwing },
        2,
        frame.contentWindow,
      );
      await step(1000);
      await step(2000);
      expect(trace).toEqual(expected);
    },
  );

  it('iframe recorder in a masked div walks once and sends limit when the mask goes', async () => {
    const wrap = wrapper('mask');
    const frame = wrap.appendChild(document.createElement('iframe'));
    for (let i = 0; i < 3; i++) addTo(frame.contentDocument!.body);
    start(
      { maxCanvases: 1, maskSelector: '.mask', workerFactory: throwing },
      2,
      frame.contentWindow,
    );
    const walks = [await walked(1000), await walked(2000)];
    wrap.className = '';
    walks.push(await walked(3000));
    expect(walks).toEqual([[1, 2, 3], [], [1, 2, 3]]);
    expect(trace).toEqual([' | ', ' | ', '1 | 2 limit,3 limit']);
  });
});

describe('CanvasManager main-thread report', () => {
  const reports = () => workerCb.mock.calls.map(([p]) => p);
  const timeOut = async (...times: number[]) => {
    for (const time of times) {
      vi.advanceTimersByTime(5000);
      await tick(time);
    }
  };

  it.each([
    ['factory throws', throwing],
    ['factory returns no worker', () => undefined],
    ['factory returns an object without postMessage', () => ({})],
    ['built-in worker has no postMessage', undefined],
  ])(
    'reports a start fallback once, after the first full snapshot (%s)',
    async (_, workerFactory) => {
      inlineWorker.mockImplementation(function () {
        return {};
      });
      addCanvas();
      start({ workerFactory: workerFactory as never });
      await tick(1000, 2000);
      expect(workerCb).not.toHaveBeenCalled();
      manager.onFullSnapshot();
      manager.onFullSnapshot();
      await tick(3000);
      expect(reports()).toEqual([
        { status: 'main-thread', reason: 'unavailable' },
      ]);
      expect(encoder.encode).toHaveBeenCalled();
    },
  );

  it('reports a worker error once, right away after the first full snapshot', async () => {
    addCanvas();
    start();
    manager.onFullSnapshot();
    await tick(1000);
    worker.onerror(new Event('error'));
    expect(reports()).toEqual([{ status: 'main-thread', reason: 'error' }]);
    worker.onerror(new Event('error'));
    manager.onFullSnapshot();
    expect(workerCb).toHaveBeenCalledTimes(1);
  });

  it('holds a worker error from before the first full snapshot until it', () => {
    start();
    worker.onerror(new Event('error'));
    expect(workerCb).not.toHaveBeenCalled();
    manager.onFullSnapshot();
    expect(reports()).toEqual([{ status: 'main-thread', reason: 'error' }]);
  });

  it('reports the switch after 3 timeouts once, with no picture data', async () => {
    addCanvas();
    start();
    manager.onFullSnapshot();
    await tick(1000);
    await timeOut(1500, 2000);
    expect(workerCb).not.toHaveBeenCalled();
    vi.advanceTimersByTime(5000);
    expect(workerCb.mock.calls).toEqual([
      [{ status: 'main-thread', reason: 'timeout' }],
    ]);
    worker.onerror(new Event('error'));
    manager.onFullSnapshot();
    await tick(3000, 4000);
    expect(workerCb).toHaveBeenCalledTimes(1);
    expect(encoder.encode).toHaveBeenCalledTimes(2);
  });

  it('reports nothing while the worker replies, or after 2 timeouts and a reply', async () => {
    addCanvas();
    start();
    manager.onFullSnapshot();
    for (let t = 1000; t <= 10000; t += 500) {
      await tick(t);
      reply({ ...FRAME, width: 100, height: 50 });
    }
    manager.onFullSnapshot();
    await timeOut(10500, 11000);
    reply({ ...FRAME, width: 100, height: 50 });
    await tick(11500);
    await timeOut(12000, 12500);
    expect(workerCb).not.toHaveBeenCalled();
    expect(worker.terminate).not.toHaveBeenCalled();
    expect(mutationCb).toHaveBeenCalledTimes(20);
  });

  it('keeps the full snapshot going and reports once when the report throws', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    workerCb.mockImplementation(throwing);
    start({ workerFactory: throwing });
    expect(() => manager.onFullSnapshot()).not.toThrow();
    expect(encoder.reset).toHaveBeenCalledTimes(1);
    manager.onFullSnapshot();
    expect(workerCb).toHaveBeenCalledTimes(1);
    expect(encoder.reset).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('does not repeat a timeout report that threw on the next full snapshot', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    workerCb.mockImplementation(throwing);
    addCanvas();
    start();
    manager.onFullSnapshot();
    await tick(1000);
    await timeOut(1500, 2000);
    expect(() => vi.advanceTimersByTime(5000)).not.toThrow();
    expect(() => manager.onFullSnapshot()).not.toThrow();
    expect(workerCb).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('reports nothing once stopped', async () => {
    start();
    manager.onFullSnapshot();
    manager.stop();
    worker.onerror(new Event('error'));
    expect(workerCb).not.toHaveBeenCalled();
  });
});

describe('CanvasManager dropped frames', () => {
  const VALID = { ...FRAME, width: 100, height: 50 };
  const drop = ({ id }) => manager.frameDropped(id);
  const forgets = () =>
    worker.postMessage.mock.calls.filter(([m]) => m.kind === 'forget');

  it('sends the latest picture of a static canvas again until it is kept', async () => {
    useRealEncoder(['a', 'a', 'a', 'a', 'a']);
    addCanvas();
    start();
    mutationCb.mockImplementationOnce(drop).mockImplementationOnce(drop);
    await tick(1000, 2000, 3000, 4000, 5000);
    expect(drawnPixels()).toEqual(['a', 'a', 'a']);
  });

  it('asks the worker to forget a dropped canvas', async () => {
    addCanvas();
    start();
    await tick(1000);
    mutationCb.mockImplementation(drop);
    reply(VALID);
    expect(worker.postMessage).toHaveBeenLastCalledWith({
      kind: 'forget',
      id: 1,
    });
  });

  it('samples dropped canvases first, in the order they were dropped', async () => {
    [1, 2, 3].forEach(() => addCanvas());
    start();
    await tick(1000);
    mutationCb.mockImplementation((m) => m.id !== 1 && drop(m));
    [3, 2, 1].forEach((id) => reply({ ...VALID, id }));
    await tick(1500);
    [2, 3, 1].forEach((id) => reply({ ...VALID, id }));
    await tick(2000);
    expect(encodedIds()).toEqual([1, 2, 3, 3, 2, 1, 2, 3, 1]);
  });

  it('shares a one-frame budget per sample between changing canvases', async () => {
    [1, 2, 3].forEach(() => addCanvas());
    const kept: number[] = [];
    let full = false;
    mutationCb.mockImplementation((m) =>
      full ? drop(m) : ((full = true), kept.push(m.id)),
    );
    start({ workerFactory: throwing });
    for (let t = 1000; t <= 6000; t += 1000) {
      full = false;
      await tick(t);
    }
    expect(kept).toEqual([1, 2, 3, 1, 2, 3]);
    expect(encoder.forget).toHaveBeenCalledWith(2);
  });

  it('forgets the drop of a canvas that leaves the page', async () => {
    const [first] = [addCanvas(), addCanvas()];
    start();
    await tick(1000);
    mutationCb.mockImplementation(drop);
    reply(VALID);
    reply({ id: 2, status: 'unchanged' });
    first.remove();
    await tick(1500);
    reply({ id: 2, status: 'unchanged' });
    document.body.appendChild(first);
    await tick(2000);
    expect(encodedIds()).toEqual([1, 2, 2, 2, 1]);
  });

  it('ignores drops of canvases it does not sample, after stop and without image sampling', async () => {
    [1, 2].forEach(() => addCanvas());
    start({ maxCanvases: 1 });
    await tick(1000);
    manager.frameDropped(2);
    manager.frameDropped(9);
    manager.stop();
    manager.frameDropped(1);
    expect(forgets()).toEqual([]);
    manager = new CanvasManager({
      recordCanvas: false,
      mutationCb,
      win: window as never,
      blockClass: 'rr-block',
      blockSelector: null,
      mirror,
      dataURLOptions: {},
    });
    expect(() => manager.frameDropped(1)).not.toThrow();
  });

  it('sends maxFrameBytes with each encode request', async () => {
    const managers = [{ maxFrameBytes: 8 }, {}].map((o) => (start(o), manager));
    addCanvas();
    await tick(1000);
    expect(worker.postMessage.mock.calls.map(([m]) => m.maxBytes)).toEqual([
      8,
      Infinity,
    ]);
    managers.forEach((m) => m.reset());
    start({ workerFactory: throwing, maxFrameBytes: 8 });
    await tick(2000);
    expect(encoder.encode.mock.calls[0][6]).toBe(8);
  });
});

describe('WebGL context tagger', () => {
  const GL1 = ['clear', 'drawArrays', 'drawElements'];
  const GL2 = [
    ...GL1,
    'drawArraysInstanced',
    'drawElementsInstanced',
    'drawRangeElements',
  ];
  let gl: Record<string, any>;
  let natives: Map<object, Record<string, unknown>>;
  const fakeGL = (methods: string[]) => {
    const proto: Record<string, unknown> = {};
    methods.forEach((m) => (proto[m] = vi.fn()));
    return { prototype: proto };
  };
  const wrapped = () =>
    [...natives].flatMap(([proto, native]) =>
      Object.keys(native).filter((m) => proto[m] !== native[m]),
    ).length;
  const draw = (canvas: HTMLCanvasElement, ctx = 'webgl', method = 'clear') =>
    gl[ctx].prototype[method].call({ canvas });
  const pageCanvas = () =>
    Object.assign(addCanvas(), { getContext: () => null });

  beforeEach(() => {
    gl = { webgl: fakeGL(GL1), webgl2: fakeGL(GL2) };
    natives = new Map(
      Object.values(gl).map((c) => [c.prototype, { ...c.prototype }]),
    );
    vi.stubGlobal('WebGLRenderingContext', gl.webgl);
    vi.stubGlobal('WebGL2RenderingContext', gl.webgl2);
    vi.setSystemTime(0);
  });

  it('installs no draw wrappers when no canvas exists at record()', async () => {
    start();
    const canvas = pageCanvas();
    draw(canvas);
    await tick(1000);
    expect([wrapped(), '__context' in canvas]).toEqual([0, false]);
  });

  it.each([
    ['webgl', 'drawArrays'],
    ['webgl2', 'drawRangeElements'],
  ])(
    'removes the wrappers at the next sample once every %s canvas from record() is tagged',
    async (ctx, method) => {
      const [a, b] = [pageCanvas(), pageCanvas()];
      start();
      expect(wrapped()).toBe(9);
      draw(a, ctx, method);
      await tick(1000);
      expect(wrapped()).toBe(9);
      draw(b, ctx);
      expect([a, b].map((c) => (c as never)['__context'])).toEqual([ctx, ctx]);
      await tick(2000);
      expect(wrapped()).toBe(0);
    },
  );

  it('removes the wrappers once the canvas from record() leaves the page', async () => {
    const canvas = pageCanvas();
    start();
    canvas.remove();
    await tick(1000);
    expect(wrapped()).toBe(0);
  });

  it('keeps tagging a canvas from record() that has not drawn yet after 10 s, and removes the wrappers once it is tagged', async () => {
    const [a, b] = [pageCanvas(), pageCanvas()];
    start();
    await tick(1000, 9000);
    draw(a, 'webgl2', 'drawElements');
    expect((a as never)['__context']).toBe('webgl2');
    vi.advanceTimersByTime(10000);
    await tick(20000);
    expect(wrapped()).toBe(9);
    draw(b);
    expect((b as never)['__context']).toBe('webgl');
    await tick(21000);
    expect(wrapped()).toBe(0);
  });

  it('drops a canvas from record() that has not drawn after 60 s and removes the wrappers', async () => {
    const canvas = pageCanvas();
    start();
    await tick(1000);
    vi.advanceTimersByTime(59999);
    expect(wrapped()).toBe(9);
    vi.advanceTimersByTime(1);
    expect(wrapped()).toBe(0);
    draw(canvas);
    expect('__context' in canvas).toBe(false);
  });

  it('keeps the draw wrappers after 60 s while a tagged canvas from record() is unreadable', () => {
    const [blank, idle] = [addCanvas(), pageCanvas()];
    webgl(blank, false);
    start();
    vi.advanceTimersByTime(60000);
    expect([wrapped(), '__context' in idle]).toEqual([9, false]);
    draw(idle);
    expect('__context' in idle).toBe(false);
  });

  it('keeps the wrappers after 10 s when no sample runs and a canvas from record() has not drawn', () => {
    pageCanvas();
    start({ initialSnapshotDelayMs: 15000 });
    vi.advanceTimersByTime(10000);
    expect(wrapped()).toBe(9);
  });

  it('gives up after 10 s once every canvas from record() is tagged', () => {
    const canvas = pageCanvas();
    start({ initialSnapshotDelayMs: 15000 });
    draw(canvas);
    vi.advanceTimersByTime(10000);
    expect(wrapped()).toBe(0);
  });

  it('keeps a wrapper added after ours on stop, and ours stops tagging', async () => {
    const canvas = pageCanvas();
    start();
    const ours = gl.webgl.prototype.drawArrays;
    const lib = vi.fn(function (this: unknown) {
      return ours.call(this);
    });
    gl.webgl.prototype.drawArrays = lib;
    manager.reset();
    manager.reset();
    draw(canvas, 'webgl', 'drawArrays');
    expect(gl.webgl.prototype.drawArrays).toBe(lib);
    expect([lib.mock.calls.length, '__context' in canvas]).toEqual([1, false]);
    natives.get(gl.webgl.prototype)!.drawArrays = lib;
    expect(wrapped()).toBe(0);
  });
});

describe('CanvasManager read after the app draws', () => {
  const GL = ['clear', 'drawArrays', 'drawElements'];
  let proto: Record<string, unknown>;
  let native: Record<string, unknown>;
  const wrapped = () => GL.filter((m) => proto[m] !== native[m]).length;
  const reads = () => vi.mocked(createImageBitmap).mock.calls.length;
  const flush = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  const draw = async (canvas: HTMLCanvasElement, wait = 100) => {
    vi.setSystemTime(Date.now() + wait);
    (proto.clear as (this: unknown) => void).call({ canvas });
    await flush();
  };
  const unreadable = (preserve = false) => {
    const canvas = addCanvas();
    webgl(canvas, preserve);
    return canvas;
  };
  const sample = async (time: number, status = 'blank') => {
    await tick(time);
    reply({ status });
    await flush();
  };

  beforeEach(() => {
    proto = {};
    GL.forEach((m) => (proto[m] = vi.fn()));
    native = { ...proto };
    vi.stubGlobal('WebGLRenderingContext', { prototype: proto });
    vi.stubGlobal('WebGL2RenderingContext', undefined);
    vi.setSystemTime(0);
    vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  });
  afterEach(() => vi.mocked(performance.now).mockRestore());

  it('reads a canvas whose last read was blank in a microtask after its draw, and sends that picture at the next sample', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    expect(reads()).toBe(1);
    const picture = { close: vi.fn() };
    vi.mocked(createImageBitmap).mockResolvedValueOnce(picture as never);
    await draw(canvas);
    expect([reads(), encodes()]).toEqual([2, 1]);
    expect(vi.mocked(createImageBitmap).mock.calls[1]).toEqual([canvas]);
    await tick(1500);
    expect([reads(), encodes()]).toEqual([2, 2]);
    expect(worker.postMessage.mock.calls.at(-1)![0].bitmap).toBe(picture);
  });

  it('reads a canvas that draws right after the sample live from the next sample on', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas, 20);
    await tick(1500);
    expect([reads(), encodes()]).toEqual([2, 2]);
    reply({ width: 100, height: 50, ...FRAME });
    await flush();
    await draw(canvas);
    expect(reads()).toBe(2);
    await tick(2000);
    expect([reads(), encodes()]).toEqual([3, 3]);
  });

  it('keeps taking pictures of a canvas that draws a while after the sample', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas, 60);
    await tick(1500);
    reply({ width: 100, height: 50, ...FRAME });
    await flush();
    await draw(canvas);
    expect(reads()).toBe(3);
  });

  it('reads at the sample as before when the blank canvas does not draw', async () => {
    unreadable();
    start();
    await sample(1000);
    await tick(1500);
    expect([reads(), encodes()]).toEqual([2, 2]);
  });

  it('takes one picture per sample, and the next one after the sample', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas);
    await draw(canvas);
    expect(reads()).toBe(2);
    await sample(1500);
    await draw(canvas);
    await draw(canvas);
    expect(reads()).toBe(3);
  });

  it('takes no picture of a canvas whose last read had content', async () => {
    const canvas = unreadable();
    start();
    await sample(1000, 'unchanged');
    await draw(canvas);
    expect(reads()).toBe(1);
  });

  it('stops taking pictures once a read at the sample has content again', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await tick(1500);
    reply({ width: 100, height: 50, ...FRAME });
    await flush();
    await draw(canvas);
    expect(reads()).toBe(2);
  });

  it('keeps taking pictures when the sent picture came from a draw', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas);
    await tick(1500);
    reply({ width: 100, height: 50, ...FRAME });
    await flush();
    await draw(canvas);
    expect(reads()).toBe(3);
  });

  it('closes the picture it still holds on reset', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas);
    expect(bitmap.close).not.toHaveBeenCalled();
    manager.reset();
    await flush();
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('ignores draws of unsampled and detached canvases', async () => {
    const detached = unreadable();
    const late = addCanvas(100, 50, -1);
    webgl(late, false);
    start();
    await sample(1000);
    await draw(late);
    detached.remove();
    await draw(detached);
    expect(reads()).toBe(1);
  });

  it('ignores draws in a hidden tab', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    await draw(canvas);
    visibility.mockRestore();
    expect(reads()).toBe(1);
  });

  it('ignores a draw whose microtask runs after stop', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas, 100);
    await tick(1500);
    reply({ status: 'blank' });
    await flush();
    vi.setSystemTime(1600);
    (proto.clear as (this: unknown) => void).call({ canvas });
    manager.reset();
    await flush();
    expect(reads()).toBe(2);
  });

  it('reads again at the sample when the canvas changed size after the draw', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    await draw(canvas);
    canvas.width = 200;
    await tick(1500);
    expect([reads(), encodes()]).toEqual([3, 2]);
    expect(bitmap.close).toHaveBeenCalledTimes(1);
  });

  it('takes no picture of a draw after stop', async () => {
    const canvas = unreadable();
    start();
    await sample(1000);
    manager.reset();
    await draw(canvas);
    expect(reads()).toBe(1);
  });

  it('keeps the draw wrappers while an unreadable canvas from record() is on the page, and removes them with it', async () => {
    const canvas = unreadable();
    start();
    expect(wrapped()).toBe(3);
    await sample(1000);
    await tick(2000, 3000);
    expect(wrapped()).toBe(3);
    canvas.remove();
    await tick(4000);
    expect(wrapped()).toBe(0);
  });

  it('arms only the canvas whose own read was blank: another canvas takes one draw read per sample', async () => {
    unreadable();
    const hover = unreadable();
    start();
    await tick(1000);
    reply({ status: 'blank' });
    worker.onmessage({ data: { id: 2, status: 'blank' } });
    await flush();
    await tick(1500);
    expect(reads()).toBe(4);
    await draw(hover);
    expect(reads()).toBe(5);
    reply({ status: 'blank' });
    await flush();
    await draw(hover);
    expect(reads()).toBe(5);
  });

  it('does not restart the animated window of a canvas when another canvas replies', async () => {
    unreadable();
    const hover = unreadable();
    start();
    await tick(1000);
    reply({ status: 'blank' });
    worker.onmessage({ data: { id: 2, status: 'blank' } });
    await flush();
    await tick(1500);
    vi.setSystemTime(1600);
    reply({ status: 'blank' });
    await flush();
    await draw(hover, 20);
    worker.onmessage({ data: { id: 2, status: 'blank' } });
    await flush();
    await tick(2000);
    const before = reads();
    await draw(hover);
    expect(reads()).toBe(before + 1);
  });

  it('removes the draw wrappers once every canvas from record() is readable', async () => {
    unreadable(true);
    start();
    await tick(1000);
    expect(wrapped()).toBe(0);
  });

  it('adds no draw wrappers without a canvas at record()', async () => {
    start();
    expect(wrapped()).toBe(0);
  });
});

describe('CanvasManager read after the page draws', () => {
  let observers: { cb: () => void; observed: Element[] }[];
  const fire = async () => {
    observers.forEach((o) => o.observed.length && o.cb());
    for (let i = 0; i < 50; i++) await Promise.resolve();
  };
  beforeEach(() => {
    observers = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observed: Element[] = [];
        constructor(public cb: () => void) {
          observers.push(this);
        }
        observe(el: Element) {
          this.observed.push(el);
        }
        disconnect() {
          this.observed = [];
        }
      },
    );
  });

  it('reads in a one-shot ResizeObserver callback on the root, not in rAF', async () => {
    addCanvas();
    start();
    await tick(1000);
    expect([observers.length, encodes()]).toEqual([1, 0]);
    expect(observers[0].observed).toEqual([document.documentElement]);
    await fire();
    expect(encodes()).toBe(1);
    expect(observers[0].observed).toEqual([]);
    await tick(1100);
    expect(observers[0].observed).toEqual([]);
    reply({ status: 'unchanged' });
    await tick(1500);
    await fire();
    expect([observers.length, encodes()]).toEqual([1, 2]);
  });

  it('reads on the next rAF when the observer has not fired', async () => {
    addCanvas();
    start();
    await tick(1000);
    expect(encodes()).toBe(0);
    await tick(1016);
    expect(encodes()).toBe(1);
    expect(observers[0].observed).toEqual([]);
  });

  it('reads in rAF without ResizeObserver', async () => {
    vi.stubGlobal('ResizeObserver', undefined);
    addCanvas();
    start();
    await tick(1000);
    expect(encodes()).toBe(1);
  });

  it('stops observing on reset', async () => {
    addCanvas();
    start();
    await tick(1000);
    manager.reset();
    expect(observers[0].observed).toEqual([]);
    await tick(1016);
    expect(encodes()).toBe(0);
  });

  it('skips hidden tabs without observing', async () => {
    addCanvas();
    const visibility = vi.spyOn(document, 'visibilityState', 'get');
    visibility.mockReturnValue('hidden');
    start();
    await tick(1000);
    visibility.mockRestore();
    expect(observers[0].observed).toEqual([]);
    expect(createImageBitmap).not.toHaveBeenCalled();
  });

  it('starts every canvas read of a sample before awaiting any', async () => {
    [1, 2, 3].forEach(() => addCanvas());
    vi.mocked(createImageBitmap).mockReturnValue(new Promise(() => undefined));
    start();
    await tick(1000);
    observers[0].cb();
    expect(createImageBitmap).toHaveBeenCalledTimes(3);
  });

  it('reports a failed read while an earlier one is pending, with no unhandled rejection', async () => {
    const rejections = vi.fn();
    process.on('unhandledRejection', rejections);
    addCanvas();
    const tainted = addCanvas();
    vi.mocked(createImageBitmap).mockImplementation((c) =>
      c === tainted
        ? Promise.reject(new DOMException('', 'SecurityError'))
        : new Promise((r) => setTimeout(() => r(bitmap as never), 10)),
    );
    start();
    await tick(1000);
    await fire();
    await new Promise((r) => setImmediate(r));
    vi.advanceTimersByTime(10);
    await fire();
    process.off('unhandledRejection', rejections);
    expect(rejections).not.toHaveBeenCalled();
    expect([encodedIds(), sent()]).toEqual([[1], ['2 tainted']]);
  });
});
