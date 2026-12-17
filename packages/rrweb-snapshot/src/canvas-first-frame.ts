import type { CanvasFirstFrameAttributes, ICanvas } from './types';
import type { DataURLOptions } from '@rrweb/types';
import dom from '@rrweb/utils';
import { is2DCanvasBlank, isShadowRoot } from './snapshot-utils';

const FIRST_FRAME_BUDGET_MS = 30;
const MAX_STEPPED_PIXELS = 16_000_000;
const OPAQUE_BLACK = new Uint32Array(new Uint8Array([0, 0, 0, 255]).buffer)[0];
let firstFrameWindowStart = 0;
let firstFrameSpentMs = 0;
// Set by snapshot(); canvases added after it get none, iframe documents get what it left.
let firstFrameSlots = Infinity;
let shadowFirstFrameSlots = Infinity;
let iframeFirstFrameSlots = 0;
let iframeSlotDoc: Document | null = null;

type Method = ((...args: unknown[]) => unknown) & {
  __rrweb_original__?: (...args: unknown[]) => unknown;
};

function callUnpatched<T>(target: T, key: keyof T, ...args: unknown[]) {
  const fn = target[key] as Method;
  return (fn.__rrweb_original__ ?? fn).apply(target, args);
}

function scratchContext(doc: Document, width: number, height: number) {
  const scratch = doc.createElement('canvas');
  Object.assign(scratch, { width, height, __rrwebScratch: true });
  return scratch.getContext('2d');
}

export function resetFirstFrameSlots(
  maxCanvases = 0,
  doc?: Document,
  isBlocked?: (canvas: HTMLCanvasElement) => boolean,
) {
  iframeSlotDoc = null;
  firstFrameSlots =
    Number.isInteger(maxCanvases) && maxCanvases > 0 ? maxCanvases : Infinity;
  shadowFirstFrameSlots = firstFrameSlots;
  if (firstFrameSlots === Infinity) return;
  doc?.querySelectorAll('canvas').forEach((canvas) => {
    if (canvas.width && canvas.height && !isBlocked?.(canvas))
      shadowFirstFrameSlots--;
  });
}

export function closeFirstFrameSlots() {
  if (firstFrameSlots === Infinity) return;
  iframeFirstFrameSlots = firstFrameSlots;
  firstFrameSlots = 0;
  shadowFirstFrameSlots = Infinity;
  iframeSlotDoc = null;
}

export function withIframeFirstFrameSlots(
  doc: Document | null,
  serialize: () => unknown,
) {
  if (firstFrameSlots === Infinity || !doc) return serialize();
  firstFrameSlots = iframeFirstFrameSlots;
  iframeSlotDoc = doc;
  try {
    return serialize();
  } finally {
    if (iframeSlotDoc === doc) closeFirstFrameSlots();
  }
}

export function takeFirstFrameSlot(canvas: HTMLCanvasElement) {
  const { width, height } = canvas;
  if (!width || !height || firstFrameSlots === Infinity) return true;
  if (iframeSlotDoc && canvas.ownerDocument !== iframeSlotDoc) return false;
  if (isShadowRoot(dom.getRootNode(canvas)) && shadowFirstFrameSlots-- <= 0)
    return false;
  return firstFrameSlots-- > 0;
}

export function releaseFirstFrameSlot({ width, height }: HTMLCanvasElement) {
  if (width && height) firstFrameSlots++;
}

function tagExistingWebGL(canvas: HTMLCanvasElement) {
  try {
    for (const name of ['webgl2', 'webgl'])
      if (callUnpatched(canvas, 'getContext', name)) {
        (canvas as ICanvas).__context = name;
        return;
      }
  } catch {
    return;
  }
}

export function canvasFirstFrame(
  canvas: HTMLCanvasElement,
  { type, quality, maxDimension = 0 }: DataURLOptions,
): CanvasFirstFrameAttributes {
  const { width, height } = canvas;
  if (!width || !height) return {};
  const start = performance.now();
  if (start - firstFrameWindowStart > 1000) {
    firstFrameWindowStart = start;
    firstFrameSpentMs = 0;
  }
  if (firstFrameSpentMs >= FIRST_FRAME_BUDGET_MS) {
    return { rr_canvasStatus: 'deferred' };
  }
  try {
    const scale = Math.min(1, maxDimension / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    let [image, sw, sh]: [HTMLCanvasElement, number, number] = [
      canvas,
      width,
      height,
    ];
    const sizes: [number, number, number, number, number, number][] = [];
    // Above the cap the scratch canvases cost main-thread time the 30 ms budget cannot stop mid-canvas, so no thin-line protection here.
    const stepped = width * height <= MAX_STEPPED_PIXELS;
    while (stepped && (sw > w * 2 || sh > h * 2)) {
      const [nw, nh] = [
        sw > w * 2 ? Math.floor(sw / 2) : sw,
        sh > h * 2 ? Math.floor(sh / 2) : sh,
      ];
      const [ew, eh] = [nw === sw ? 0 : sw % 2, nh === sh ? 0 : sh % 2];
      sizes.push([
        nw,
        nh,
        nw === sw ? sw : nw * 2,
        nh === sh ? sh : nh * 2,
        ew,
        eh,
      ]);
      [sw, sh] = [nw + ew, nh + eh];
    }
    const [dw, dh] = [sw > w ? w * 2 : w, sh > h ? h * 2 : h];
    if (stepped && (dw !== sw || dh !== sh)) sizes.push([dw, dh, sw, sh, 0, 0]);
    for (const [stepW, stepH, srcW, srcH, ew, eh] of sizes) {
      const step = scratchContext(canvas.ownerDocument, stepW + ew, stepH + eh);
      if (!step) return {};
      const draw = (...args: number[]) =>
        callUnpatched(step, 'drawImage', image, ...args);
      draw(0, 0, srcW, srcH, 0, 0, stepW, stepH);
      if (ew) draw(srcW, 0, 1, srcH, stepW, 0, 1, stepH);
      if (eh) draw(0, srcH, srcW, 1, 0, stepH, stepW, 1);
      if (ew && eh) draw(srcW, srcH, 1, 1, stepW, stepH, 1, 1);
      image = step.canvas;
    }
    const ctx = scratchContext(canvas.ownerDocument, w, h);
    if (!ctx) return {};
    ctx.imageSmoothingQuality = 'high';
    callUnpatched(ctx, 'drawImage', image, 0, 0, w, h);
    let blank = is2DCanvasBlank(ctx.canvas);
    if (!('__context' in canvas) && !blank) tagExistingWebGL(canvas);
    const context = (canvas as ICanvas).__context;
    const gl =
      /^webgl2?$/.test(context) &&
      (canvas.getContext(context) as WebGLRenderingContext);
    const attrs = gl && callUnpatched(gl, 'getContextAttributes');
    const unreadableWebGL =
      (attrs as WebGLContextAttributes | null)?.preserveDrawingBuffer === false;
    // An opaque canvas that was rendered all black from the start is reported
    // as webgl-blank: an unreadable buffer and a black render look the same.
    const blankPixel =
      unreadableWebGL && (attrs as WebGLContextAttributes).alpha === false
        ? OPAQUE_BLACK
        : 0;
    if (blankPixel) blank = is2DCanvasBlank(ctx.canvas, blankPixel);
    if (!blank) {
      return { rr_dataURL: ctx.canvas.toDataURL(type, quality) };
    }
    if (!unreadableWebGL) return {};
    firstFrameSlots++;
    return { rr_canvasStatus: 'webgl-blank' };
  } catch (e) {
    if ((e as Error)?.name !== 'SecurityError') return {};
    firstFrameSlots++;
    return { rr_canvasStatus: 'tainted' };
  } finally {
    firstFrameSpentMs += performance.now() - start;
  }
}
