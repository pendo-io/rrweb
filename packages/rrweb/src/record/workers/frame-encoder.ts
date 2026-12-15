import { encode } from 'base64-arraybuffer';
import type { CanvasWorkerResponse, DataURLOptions } from '@rrweb/types';

const WEBP = 'image/webp';
const JPEG = 'image/jpeg';
const PNG = 'image/png';
export const ALLOWED_TYPES: readonly string[] = [WEBP, JPEG, PNG];
const MAX_SHRINKS = 2;

export type FrameCanvas = {
  width: number;
  height: number;
  getContext(
    id: '2d',
  ):
    | (Pick<CanvasRenderingContext2D, 'drawImage' | 'clearRect'> &
        Partial<
          Pick<
            CanvasRenderingContext2D,
            'getImageData' | 'imageSmoothingQuality'
          >
        >)
    | null;
  convertToBlob?: (o: { type?: string; quality?: number }) => Promise<Blob>;
  toBlob?: (cb: (b: Blob | null) => void, type?: string, q?: number) => void;
};

function fitToMaxDimension(w: number, h: number, max = 0) {
  const scale = max > 0 ? Math.min(1, max / Math.max(w, h)) : 1;
  return {
    width: Math.max(1, Math.round(w * scale)),
    height: Math.max(1, Math.round(h * scale)),
  };
}

const isSize = (n: number) => typeof n === 'number' && n > 0 && n < Infinity;

const emptyCanvas = (width: number, height: number) =>
  typeof OffscreenCanvas !== 'undefined'
    ? new OffscreenCanvas(width, height)
    : Object.assign(document.createElement('canvas'), { width, height });

export class FrameEncoder {
  private lastBase64: Map<number, string> = new Map();
  private sent = new Set<number>();
  private transparentBase64: Map<string, string> = new Map();
  private webpUnsupported = false;
  private steps: FrameCanvas[] = [];
  private queue: Promise<void> = Promise.resolve();

  constructor(private canvas: FrameCanvas) {}

  public async encode(
    id: number,
    source: CanvasImageSource,
    width: number,
    height: number,
    { type, quality: q, maxDimension }: DataURLOptions = {},
    skipBlank = false,
    maxBytes = Infinity,
    opaque = false,
  ): Promise<CanvasWorkerResponse> {
    const previous = this.queue;
    let done: () => void;
    this.queue = new Promise((resolve) => (done = resolve));
    await previous;
    if (!(maxBytes > 0)) maxBytes = Infinity;
    try {
      if (!isSize(width) || !isSize(height)) throw new RangeError('size');
      const quality =
        typeof q === 'number' && Number.isFinite(q)
          ? Math.min(1, Math.max(0, q))
          : undefined;
      let size = fitToMaxDimension(width, height, maxDimension);
      this.canvas.width = size.width;
      this.canvas.height = size.height;
      const ctx = this.canvas.getContext('2d');
      if (!ctx) throw new Error('no 2d context');
      const key = [size.width, size.height, type, quality].join();
      if (!this.transparentBase64.has(key)) {
        const empty = emptyCanvas(size.width, size.height);
        ctx.drawImage(empty, 0, 0, size.width, size.height);
        const blank = await this.toBlob(type, quality);
        this.transparentBase64.set(key, encode(await blank.arrayBuffer()));
      }
      ctx.clearRect(0, 0, size.width, size.height);
      this.drawScaled(ctx, source, width, height, size);
      if (opaque && !this.sent.has(id) && this.isOpaqueBlack()) {
        return { id, status: 'blank' };
      }
      const blob = await this.toBlob(type, quality);
      if (!ALLOWED_TYPES.includes(blob.type)) throw new TypeError(blob.type);
      const base64 = encode(await blob.arrayBuffer());

      const blank = this.transparentBase64.get(key) === base64;
      if (blank && (skipBlank || !this.lastBase64.has(id))) {
        return { id, status: 'blank' };
      }
      if (this.lastBase64.get(id) === base64) {
        return { id, status: 'unchanged' };
      }
      let [out, data] = [blob, base64];
      for (let i = 0; i < MAX_SHRINKS && data.length > maxBytes; i++) {
        const scale = Math.sqrt(maxBytes / data.length) * 0.9;
        size = fitToMaxDimension(size.width * scale, size.height * scale);
        this.canvas.width = size.width;
        this.canvas.height = size.height;
        this.drawScaled(ctx, source, width, height, size);
        out = await this.toBlob(type, quality);
        data = encode(await out.arrayBuffer());
      }
      this.lastBase64.set(id, base64);
      this.sent.add(id);
      return {
        id,
        status: 'frame',
        type: out.type,
        base64: data,
        width,
        height,
      };
    } catch (e) {
      const reason =
        (e as Error)?.name === 'SecurityError' ? 'tainted' : 'encode-error';
      return { id, status: 'error', reason };
    } finally {
      done!();
    }
  }

  public forget(id: number) {
    this.queue = this.queue.then(() => {
      this.lastBase64.delete(id);
    });
  }

  public reset() {
    this.queue = this.queue.then(() => {
      this.lastBase64.clear();
      this.sent.clear();
      this.transparentBase64.clear();
      this.steps = [];
    });
  }

  private drawScaled(
    ctx: NonNullable<ReturnType<FrameCanvas['getContext']>>,
    source: CanvasImageSource,
    sw: number,
    sh: number,
    { width, height }: { width: number; height: number },
  ) {
    let image = source;
    let i = 0;
    const drawStep = (
      w: number,
      h: number,
      srcW: number,
      srcH: number,
      edgeW = 0,
      edgeH = 0,
    ) => {
      let step = this.steps[i];
      if (!step) step = emptyCanvas(w + edgeW, h + edgeH) as FrameCanvas;
      else if (step.width !== w + edgeW || step.height !== h + edgeH)
        Object.assign(step, { width: w + edgeW, height: h + edgeH });
      this.steps[i++] = step;
      const stepCtx = step.getContext('2d');
      if (!stepCtx) throw new Error('no 2d context');
      stepCtx.clearRect(0, 0, w + edgeW, h + edgeH);
      stepCtx.drawImage(image, 0, 0, srcW, srcH, 0, 0, w, h);
      if (edgeW) stepCtx.drawImage(image, srcW, 0, 1, srcH, w, 0, 1, h);
      if (edgeH) stepCtx.drawImage(image, 0, srcH, srcW, 1, 0, h, w, 1);
      if (edgeW && edgeH)
        stepCtx.drawImage(image, srcW, srcH, 1, 1, w, h, 1, 1);
      image = step as CanvasImageSource;
    };
    while (sw > width * 2 || sh > height * 2) {
      const [nw, nh] = [
        sw > width * 2 ? Math.floor(sw / 2) : sw,
        sh > height * 2 ? Math.floor(sh / 2) : sh,
      ];
      const [ew, eh] = [nw === sw ? 0 : sw % 2, nh === sh ? 0 : sh % 2];
      drawStep(
        nw,
        nh,
        nw === sw ? sw : nw * 2,
        nh === sh ? sh : nh * 2,
        ew,
        eh,
      );
      [sw, sh] = [nw + ew, nh + eh];
    }
    const dw = sw > width ? width * 2 : width;
    const dh = sh > height ? height * 2 : height;
    if (dw !== sw || dh !== sh) drawStep(dw, dh, sw, sh);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(image, 0, 0, width, height);
  }

  // Without WebP (Safari), opaque frames use JPEG because PNG is too big for
  // the byte budget. Anything with transparency stays PNG (JPEG has no alpha).
  private async toBlob(type?: string, quality?: number): Promise<Blob> {
    if (type !== WEBP) return this.encodeCanvas(type, quality);
    if (!this.webpUnsupported) {
      const blob = await this.encodeCanvas(WEBP, quality);
      if (blob.type === WEBP) return blob;
      this.webpUnsupported = true;
    }
    return this.encodeCanvas(this.isOpaque() ? JPEG : PNG, quality);
  }

  private isOpaque(): boolean {
    const { width, height } = this.canvas;
    const ctx = this.canvas.getContext('2d');
    const data = ctx?.getImageData?.(0, 0, width, height).data;
    if (!data) return false;
    for (let i = 3; i < data.length; i += 4) {
      if (data[i] !== 255) return false;
    }
    return true;
  }

  private isOpaqueBlack(): boolean {
    const { width, height } = this.canvas;
    const ctx = this.canvas.getContext('2d');
    const data = ctx?.getImageData?.(0, 0, width, height).data;
    if (!data) return false;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] | data[i + 1] | data[i + 2] || data[i + 3] !== 255)
        return false;
    }
    return true;
  }

  private encodeCanvas(type?: string, quality?: number): Promise<Blob> {
    const { canvas } = this;
    if (canvas.convertToBlob) return canvas.convertToBlob({ type, quality });
    return new Promise((resolve, reject) =>
      canvas.toBlob!(
        (b) => (b ? resolve(b) : reject(new Error())),
        type,
        quality,
      ),
    );
  }
}
