import type { CanvasFirstFrameAttributes, ICanvas } from './types';
import type { DataURLOptions } from '@rrweb/types';
import dom from '@rrweb/utils';
import { is2DCanvasBlank, isShadowRoot } from './snapshot-utils';

const FIRST_FRAME_BUDGET_MS = 30;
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
    if (!iframeSlotDoc) return { rr_canvasStatus: 'deferred' };
    firstFrameSlots++;
    return { rr_canvasStatus: 'limit' };
  }
  try {
    const context = (canvas as ICanvas).__context;
    const gl =
      /^webgl2?$/.test(context) &&
      (canvas.getContext(context) as WebGLRenderingContext);
    const attrs = gl && callUnpatched(gl, 'getContextAttributes');
    const unreadableWebGL =
      (attrs as WebGLContextAttributes | null)?.preserveDrawingBuffer === false;
    const scale = Math.min(1, maxDimension / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const scratch = canvas.ownerDocument.createElement('canvas');
    Object.assign(scratch, { width: w, height: h, __rrwebScratch: true });
    const ctx = scratch.getContext('2d');
    if (!ctx) return {};
    callUnpatched(ctx, 'drawImage', canvas, 0, 0, w, h);
    if (!is2DCanvasBlank(scratch)) {
      return { rr_dataURL: scratch.toDataURL(type, quality) };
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
