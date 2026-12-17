import dom, { mutationObserverCtor } from '@rrweb/utils';
import {
  isCanvasBlockedInShadow,
  isCanvasMasked,
  isShadowRoot,
} from 'rrweb-snapshot';
import type { ICanvas, Mirror } from 'rrweb-snapshot';
import type {
  blockClass,
  canvasManagerMutationCallback,
  canvasMutationCallback,
  canvasMutationCommand,
  canvasMutationWithType,
  IWindow,
  listenerHandler,
  CanvasArg,
  DataURLOptions,
  CanvasWorkerResponse,
  canvasStatusCallback,
  canvasStatusPayload,
  canvasWorkerCallback,
  canvasWorkerPayload,
} from '@rrweb/types';
import { isBlocked } from '../../../utils';
import { CanvasContext } from '@rrweb/types';
import initCanvas2DMutationObserver from './2d';
import initCanvasContextObserver, { initWebGLContextTagger } from './canvas';
import initCanvasWebGLMutationObserver from './webgl';
import ImageBitmapDataURLWorker from '../../workers/image-bitmap-data-url-worker?worker&inline';
import { ALLOWED_TYPES, FrameEncoder } from '../../workers/frame-encoder';
import type { CanvasOptions } from '../../../types';

const DEFAULT_MAX_CANVASES = 5;
const WORKER_TIMEOUT_MS = 5000;
const MAX_WORKER_TIMEOUTS = 3;
const HIDDEN_RECHECK_MS = 2000;
const ANIMATED_MS = 50;
const noop = () => undefined;

export type RafStamps = { latestId: number; invokeId: number | null };

type pendingCanvasMutationsMap = Map<
  HTMLCanvasElement,
  canvasMutationWithType[]
>;

export class CanvasManager {
  private pendingCanvasMutations: pendingCanvasMutationsMap = new Map();
  private rafStamps: RafStamps = { latestId: 0, invokeId: null };
  private mirror: Mirror;

  private mutationCb: canvasMutationCallback;
  private resetObservers?: listenerHandler;
  private onFullSnapshotCb?: () => void;
  private onFrameDroppedCb?: (id: number) => void;
  private attachFrameCb?: (iframe: HTMLIFrameElement) => void;
  private frozen = false;
  private locked = false;
  public stopped = false;
  public readonly maskSelector: string | null;

  public stop() {
    this.stopped = true;
    this.reset();
  }

  public reset() {
    this.pendingCanvasMutations.clear();
    this.resetObservers && this.resetObservers();
  }

  public onFullSnapshot() {
    this.onFullSnapshotCb?.();
  }

  public attachFrame(iframe: HTMLIFrameElement) {
    this.attachFrameCb?.(iframe);
  }

  public frameDropped(id: number) {
    this.onFrameDroppedCb?.(id);
  }

  public freeze() {
    this.frozen = true;
  }

  public unfreeze() {
    this.frozen = false;
  }

  public lock() {
    this.locked = true;
  }

  public unlock() {
    this.locked = false;
  }

  constructor(options: {
    recordCanvas: boolean;
    mutationCb: canvasMutationCallback;
    win: IWindow;
    blockClass: blockClass;
    blockSelector: string | null;
    mirror: Mirror;
    sampling?: 'all' | number;
    dataURLOptions: DataURLOptions;
    canvasOptions?: CanvasOptions;
    statusCb?: canvasStatusCallback;
    workerCb?: canvasWorkerCallback;
  }) {
    const {
      sampling = 'all',
      win,
      blockClass,
      blockSelector,
      recordCanvas,
      dataURLOptions,
      canvasOptions = {},
    } = options;
    this.mutationCb = options.mutationCb;
    this.mirror = options.mirror;
    this.maskSelector = canvasOptions.maskSelector || null;
    try {
      if (this.maskSelector)
        win.document.createElement('a').closest(this.maskSelector);
    } catch {
      console.warn('Invalid canvasOptions.maskSelector, no canvas is read');
      this.maskSelector = '*';
    }

    if (recordCanvas && sampling === 'all')
      this.initCanvasMutationObserver(win, blockClass, blockSelector);
    if (recordCanvas && typeof sampling === 'number')
      this.initCanvasFPSObserver(sampling, win, blockClass, blockSelector, {
        dataURLOptions,
        canvasOptions,
        statusCb: options.statusCb,
        workerCb: options.workerCb,
      });
  }

  private processMutation: canvasManagerMutationCallback = (
    target,
    mutation,
  ) => {
    if (isCanvasMasked(target, this.maskSelector)) return;
    const newFrame =
      this.rafStamps.invokeId &&
      this.rafStamps.latestId !== this.rafStamps.invokeId;
    if (newFrame || !this.rafStamps.invokeId)
      this.rafStamps.invokeId = this.rafStamps.latestId;

    if (!this.pendingCanvasMutations.has(target)) {
      this.pendingCanvasMutations.set(target, []);
    }

    this.pendingCanvasMutations.get(target)!.push(mutation);
  };

  private initCanvasFPSObserver(
    fps: number,
    win: IWindow,
    blockClass: blockClass,
    blockSelector: string | null,
    options: {
      dataURLOptions: DataURLOptions;
      canvasOptions: CanvasOptions;
      statusCb?: canvasStatusCallback;
      workerCb?: canvasWorkerCallback;
    },
  ) {
    const { dataURLOptions, canvasOptions, statusCb, workerCb } = options;
    const {
      workerFactory,
      fallbackMaxFps = 1,
      forcePreserveDrawingBuffer = true,
      maxCanvases: max,
      maxFrameBytes: maxBytes,
    } = canvasOptions;
    const maxFrameBytes =
      typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : Infinity;
    const maxCanvases =
      (Number.isInteger(max) || max === Infinity) && max! > 0
        ? max!
        : DEFAULT_MAX_CANVASES;
    const canvasContextReset = initCanvasContextObserver(
      win,
      blockClass,
      blockSelector,
      forcePreserveDrawingBuffer,
    );
    const afterDraws: Map<
      number,
      { read: Promise<ImageBitmap>; width: number; height: number }
    > = new Map();
    const dropAfterDraw = (id: number) => {
      afterDraws.get(id)?.read.then((b) => b.close(), noop);
      afterDraws.delete(id);
    };
    const blank: Set<number> = new Set();
    const glTagger = initWebGLContextTagger(win, {
      isUnreadable: (canvas) => !!unreadableWebGL(canvas),
      onDraw: (canvas) => {
        const id = this.mirror.getId(canvas);
        const { width, height } = canvas;
        if (
          stopped ||
          !width ||
          !height ||
          !canvas.isConnected ||
          win.document.visibilityState === 'hidden' ||
          !blank.has(id)
        )
          return;
        if (performance.now() - (armedAt.get(id) ?? 0) < ANIMATED_MS)
          animated.add(id);
        dropAfterDraw(id);
        const read = new Promise<ImageBitmap>((resolve) =>
          resolve(createImageBitmap(canvas)),
        );
        read.catch(noop);
        afterDraws.set(id, { read, width, height });
      },
    });
    const animated: Set<number> = new Set();
    const armedAt: Map<number, number> = new Map();
    const arm = (id: number) => {
      const canvas = canvases.get(id);
      if (!canvas) return;
      armedAt.set(id, performance.now());
      glTagger.arm(canvas);
    };
    const armBlank = () => blank.forEach(arm);
    const frames: Map<
      Window,
      {
        iframe: HTMLIFrameElement;
        doc: Document;
        tagger: { check: () => void };
        reset: () => void;
      }
    > = new Map();
    const detachFrame = (frameWin: Window) => {
      const frame = frames.get(frameWin);
      frames.delete(frameWin);
      try {
        frame?.reset();
      } catch {
        return;
      }
    };
    const pruneFrames = () =>
      frames.forEach(({ iframe, doc }, frameWin) => {
        if (iframe.contentDocument !== doc) detachFrame(frameWin);
      });
    this.attachFrameCb = (iframe) => {
      try {
        const frameWin = iframe.contentWindow as IWindow | null;
        const doc = iframe.contentDocument;
        if (stopped || !frameWin || !doc) return;
        if (frames.get(frameWin)?.doc === doc) return;
        detachFrame(frameWin);
        const contextReset = initCanvasContextObserver(
          frameWin,
          blockClass,
          blockSelector,
          forcePreserveDrawingBuffer,
        );
        const tagger = initWebGLContextTagger(frameWin);
        frames.set(frameWin, {
          iframe,
          doc,
          tagger,
          reset: () => {
            contextReset();
            tagger.reset();
          },
        });
      } catch {
        return;
      }
    };
    const inFlight: Map<number, [number, number, number, boolean, boolean]> =
      new Map();
    let requests = 0;
    const timeoutRounds: Set<number> = new Set();
    const tooBig: Set<number> = new Set();
    let stale: Set<number> = new Set();
    const timers: Map<number, ReturnType<typeof setTimeout>> = new Map();
    const clearTimers = () => {
      timers.forEach((t) => clearTimeout(t));
      timers.clear();
    };
    const statuses: Map<number, canvasStatusPayload['reason']> = new Map();
    let resend: Set<number> = new Set();
    const dropped: Set<number> = new Set();
    let canvases: Map<number, HTMLCanvasElement> = new Map();
    let observedIds: Set<number> = new Set();
    let keepObserved = true;
    let encoder: FrameEncoder | undefined;
    let stopped = false;
    let busy = false;
    let snapshotTaken = false;
    let fallback: canvasWorkerPayload['reason'] | undefined;
    const reportFallback = () => {
      if (!fallback || !snapshotTaken || stopped) return;
      const reason = fallback;
      fallback = undefined;
      try {
        workerCb?.({ status: 'main-thread', reason });
      } catch (e) {
        console.warn('Canvas main-thread report failed', e);
      }
    };

    const isNew = (id: number, reason?: canvasStatusPayload['reason']) =>
      (statuses.get(id) ?? 'readable') !== (reason ?? 'readable') ||
      resend.has(id);

    const report = (id: number, reason?: canvasStatusPayload['reason']) => {
      const canvas = canvases.get(id);
      if (stopped || !canvas || !isNew(id, reason)) return;
      resend.delete(id);
      reason ? statuses.set(id, reason) : statuses.delete(id);
      statusCb?.({
        id,
        status:
          reason === 'limit' ? 'skipped' : reason ? 'unreadable' : 'readable',
        reason,
        context: ((canvas as ICanvas).__context ||
          'unknown') as canvasStatusPayload['context'],
        width: canvas.width,
        height: canvas.height,
      });
    };

    const unreadable = (id: number) =>
      statuses.get(id) === 'tainted' || statuses.get(id) === 'webgl-blank';

    const unreadableWebGL = (canvas?: HTMLCanvasElement) => {
      const ctxName = (canvas as ICanvas | undefined)?.__context;
      if (!canvas || (ctxName !== 'webgl' && ctxName !== 'webgl2')) return null;
      const gl = canvas.getContext(ctxName) as WebGLRenderingContext | null;
      const attrs = gl?.getContextAttributes();
      return attrs?.preserveDrawingBuffer === false ? attrs : null;
    };

    const onResponse = (data: CanvasWorkerResponse, isTimeout = false) => {
      const { id, status, reason, base64, type, width, height, seq } = (data ??
        {}) as { id: number; type: string; [key: string]: unknown };
      const size = inFlight.get(id);
      if (!size || (seq !== undefined && seq !== size[2])) return;
      inFlight.delete(id);
      if (!isTimeout) timeoutRounds.clear();
      clearTimeout(timers.get(id));
      timers.delete(id);
      if (stale.delete(id) || !observedIds.has(id)) return;
      if (status === 'error')
        return report(id, reason === 'tainted' ? reason : 'encode-error');
      if (status === 'blank' && size[3]) {
        blank.add(id);
        arm(id);
        return report(id, 'webgl-blank');
      }
      if (status === 'frame' && !size[4]) blank.delete(id);
      if (stopped || status !== 'frame') return;
      if (
        !ALLOWED_TYPES.includes(type) ||
        typeof base64 !== 'string' ||
        width !== size[0] ||
        height !== size[1]
      )
        return report(id, 'encode-error');
      if (base64.length > maxFrameBytes) {
        if (!tooBig.has(id)) report(id, 'encode-error');
        tooBig.add(id);
        return;
      }
      if (statuses.get(id) !== 'webgl-blank' || resend.has(id)) report(id);

      dropped.delete(id);
      this.mutationCb({
        id,
        type: CanvasContext['2D'],
        commands: [
          {
            property: 'clearRect', // wipe canvas
            args: [0, 0, width, height],
          },
          {
            property: 'drawImage', // draws (semi-transparent) image
            args: [
              {
                rr_type: 'ImageBitmap',
                args: [
                  {
                    rr_type: 'Blob',
                    data: [{ rr_type: 'ArrayBuffer', base64 }],
                    type,
                  },
                ],
              } as CanvasArg,
              0,
              0,
              width,
              height,
            ],
          },
        ],
      });
    };

    let timeBetweenSnapshots = 1000 / fps;
    let worker: Worker | undefined;
    const useMainThread = (reason: canvasWorkerPayload['reason']) => {
      if (encoder) return;
      fallback = reason;
      worker?.terminate?.();
      worker = undefined;
      inFlight.clear();
      stale.clear();
      clearTimers();
      encoder = new FrameEncoder(win.document.createElement('canvas'));
      timeBetweenSnapshots =
        1000 / Math.min(fps, fallbackMaxFps > 0 ? fallbackMaxFps : 1);
      reportFallback();
    };
    try {
      worker = workerFactory ? workerFactory() : new ImageBitmapDataURLWorker();
    } catch {
      worker = undefined;
    }
    if (typeof worker?.postMessage === 'function') {
      worker.onmessage = (e: MessageEvent<CanvasWorkerResponse>) =>
        onResponse(e.data);
      worker.onerror = () => useMainThread('error');
    } else {
      useMainThread('unavailable');
    }

    const forget = (id: number) =>
      worker ? worker.postMessage({ kind: 'forget', id }) : encoder?.forget(id);
    this.onFrameDroppedCb = (id) => {
      if (!observedIds.has(id)) return;
      dropped.add(id);
      forget(id);
    };

    this.onFullSnapshotCb = () => {
      snapshotTaken = true;
      reportFallback();
      resend = new Set(statuses.keys());
      stale = new Set(inFlight.keys());
      tooBig.clear();
      unwatch();
      keepObserved = false;
      worker ? worker.postMessage({ kind: 'reset' }) : encoder?.reset();
    };

    let lastSnapshotTime = 0;
    let rafId: number;

    const getCanvas = (): HTMLCanvasElement[] => {
      const matchedCanvas: HTMLCanvasElement[] = [];
      const docs = [win.document];
      for (const doc of docs) {
        doc.querySelectorAll('canvas').forEach((canvas) => {
          if (!isBlocked(canvas, blockClass, blockSelector, true)) {
            matchedCanvas.push(canvas);
          }
        });
        doc.querySelectorAll('iframe').forEach((iframe) => {
          const child = iframe.contentDocument;
          if (
            child &&
            !isBlocked(iframe, blockClass, blockSelector, true) &&
            !isCanvasBlockedInShadow(iframe, blockClass, blockSelector)
          )
            docs.push(child);
        });
      }
      return matchedCanvas;
    };

    const hidden: Map<number, number> = new Map();
    let watched: WeakSet<Node> = new WeakSet();
    let onPath: WeakSet<Node> = new WeakSet();
    const forgetHidden = () => {
      hidden.clear();
      onPath = new WeakSet();
    };
    const unwatch = () => {
      forgetHidden();
      watched = new WeakSet();
      watcher.disconnect();
    };
    const selectors = `${blockSelector || ''} ${this.maskSelector || ''}`;
    const simple = !/[:+~|\\]/.test(selectors);
    const moves = (n: Node) =>
      n.nodeType === 1 &&
      (/^(canvas|slot|iframe)$/i.test(n.nodeName) ||
        !!dom.querySelector(n as Element, 'canvas,slot,iframe'));
    const relevant = (records: MutationRecord[]) =>
      records.some(
        (r) =>
          !simple ||
          (r.type === 'attributes'
            ? onPath.has(r.target) || r.target.nodeName === 'SLOT'
            : Array.from(r.addedNodes).some(moves)) ||
          Array.from(r.removedNodes).some(moves),
      );
    const watcher = new (mutationObserverCtor()[0] as typeof MutationObserver)(
      (records) => relevant(records) && forgetHidden(),
    );
    const attributeFilter = !simple
      ? undefined
      : ['class', 'id', 'slot', 'name'].concat(
          (selectors.match(/\[\s*[^\s~|^$*=\]]+/g) || []).map((a) =>
            a.slice(1).trim().toLowerCase(),
          ),
        );
    const observe = (root: Node | null) => {
      if (!root || watched.has(root)) return;
      watched.add(root);
      watcher.observe(root, {
        attributes: true,
        attributeFilter,
        childList: true,
        subtree: true,
      });
    };
    const watch = (canvas: Element) => {
      for (let el: Element | null = canvas; el; ) {
        const parent = dom.parentNode(el);
        onPath.add(el);
        if (parent && !dom.parentNode(parent)) observe(parent);
        el =
          dom.assignedSlot(el) ||
          (parent && isShadowRoot(parent)
            ? dom.host(parent)
            : dom.parentElement(el) ||
              (parent as Document | null)?.defaultView?.frameElement ||
              null);
      }
    };

    const isShown = (id: number) => {
      const canvas = canvases.get(id)!;
      const checked = hidden.get(id);
      if (
        checked === undefined ||
        lastSnapshotTime - checked > HIDDEN_RECHECK_MS
      ) {
        if (
          !isCanvasBlockedInShadow(canvas, blockClass, blockSelector) &&
          !isCanvasMasked(canvas, this.maskSelector)
        )
          return true;
        if (checked === undefined) watch(canvas);
        hidden.set(id, lastSnapshotTime);
      }
      canvases.delete(id);
      return false;
    };

    const snapshotCanvases = async () => {
      if (relevant(watcher.takeRecords())) forgetHidden();
      canvases = new Map();
      for (const canvas of getCanvas()) {
        const id = this.mirror.getId(canvas);
        if (id !== -1 && canvas.width && canvas.height)
          canvases.set(id, canvas);
      }
      const ids = new Set(
        [...observedIds].filter(
          (id) =>
            keepObserved && canvases.has(id) && !unreadable(id) && isShown(id),
        ),
      );
      keepObserved = true;
      const byReadable = [...canvases.keys()].sort(
        (a, b) => +unreadable(a) - +unreadable(b),
      );
      for (const id of byReadable) {
        if (ids.has(id)) continue;
        const reason = unreadable(id) ? statuses.get(id) : 'limit';
        const free = ids.size < maxCanvases;
        // Walk only before taking a slot or sending a new status; isShown drops hidden canvases.
        // Rule: no canvas takes a slot without a walk in the same tick.
        if ((free || reason !== 'limit' || isNew(id, reason)) && !isShown(id))
          continue;
        free ? ids.add(id) : report(id, reason);
      }
      statuses.forEach((_, id) => canvases.has(id) || statuses.delete(id));
      observedIds.forEach((id) => {
        if (ids.has(id)) return;
        if (inFlight.has(id)) stale.add(id);
        dropped.delete(id);
        dropAfterDraw(id);
        blank.delete(id);
        armedAt.delete(id);
        animated.delete(id);
        forget(id);
      });
      observedIds = ids;
      const reads = [];
      for (const id of new Set([...dropped, ...ids])) {
        const canvas = canvases.get(id)!;
        if (inFlight.has(id)) continue;
        if (statuses.get(id) === 'tainted' && !resend.has(id)) continue;

        // The browser throws if the canvas is 0 in size
        // Uncaught (in promise) DOMException: Failed to execute 'createImageBitmap' on 'Window': The source image width is 0.
        // Assuming the same happens with height
        const { width, height } = canvas;
        if (!width || !height || !canvas.isConnected || stopped) continue;

        const seq = ++requests;
        const glAttrs = unreadableWebGL(canvas);
        const skipBlank = !!glAttrs;
        const held = afterDraws.get(id);
        afterDraws.delete(id);
        const reuse = held?.width === width && held.height === height;
        inFlight.set(id, [width, height, seq, skipBlank, reuse]);
        if (reuse && animated.delete(id)) blank.delete(id);
        const opaque = glAttrs?.alpha === false;
        if (held && !reuse) held.read.then((b) => b.close(), noop);
        const read = reuse
          ? held.read
          : new Promise<ImageBitmap>((resolve) =>
              resolve(createImageBitmap(canvas)),
            );
        read.catch(noop);
        reads.push({ id, width, height, seq, skipBlank, opaque, read });
      }
      armBlank();
      const round = lastSnapshotTime;
      for (const { id, width, height, seq, skipBlank, opaque, read } of reads) {
        try {
          const bitmap = await read;
          if (stopped) {
            bitmap.close();
            continue;
          }
          if (worker) {
            worker.postMessage(
              {
                kind: 'encode',
                id,
                bitmap,
                width,
                height,
                dataURLOptions,
                skipBlank,
                opaque,
                seq,
                maxBytes: maxFrameBytes,
              },
              [bitmap],
            );
            timers.set(
              id,
              setTimeout(() => {
                worker?.postMessage({ kind: 'forget', id });
                onResponse(
                  { id, status: 'error', reason: 'encode-error', seq },
                  true,
                );
                timeoutRounds.add(round);
                if (timeoutRounds.size >= MAX_WORKER_TIMEOUTS)
                  useMainThread('timeout');
              }, WORKER_TIMEOUT_MS),
            );
            continue;
          }
          try {
            onResponse(
              await encoder!.encode(
                id,
                bitmap,
                width,
                height,
                dataURLOptions,
                skipBlank,
                maxFrameBytes,
                opaque,
              ),
            );
          } finally {
            bitmap.close();
          }
        } catch (e) {
          inFlight.delete(id);
          const { name } = e as Error;
          if (name === 'DataCloneError' || name === 'SecurityError')
            report(id, 'tainted');
        }
      }
    };

    let armed = false;
    const read = () => {
      armed = false;
      afterDraw?.disconnect();
      void snapshotCanvases().finally(() => (busy = false));
    };
    const afterDraw =
      typeof win.ResizeObserver === 'function'
        ? new win.ResizeObserver(read)
        : undefined;

    const takeCanvasSnapshots = (timestamp: DOMHighResTimeStamp) => {
      rafId = requestAnimationFrame(takeCanvasSnapshots);
      if (armed) return read();
      if (
        busy ||
        win.document.visibilityState === 'hidden' ||
        (lastSnapshotTime &&
          timestamp - lastSnapshotTime < timeBetweenSnapshots)
      )
        return;
      lastSnapshotTime = timestamp;
      glTagger.check();
      pruneFrames();
      frames.forEach((frame) => frame.tagger.check());
      busy = true;
      const root = win.document.documentElement;
      if (!afterDraw || !root) return read();
      armed = true;
      // Trade-off: observing <html> can make page ResizeObserver callbacks that
      // change layout run once more in the frames we sample.
      afterDraw.observe(root);
    };

    const startTimeout = setTimeout(() => {
      rafId = requestAnimationFrame(takeCanvasSnapshots);
    }, canvasOptions.initialSnapshotDelayMs);

    this.resetObservers = () => {
      stopped = true;
      this.onFullSnapshotCb = undefined;
      this.onFrameDroppedCb = undefined;
      this.attachFrameCb = undefined;
      canvasContextReset();
      glTagger.reset();
      Array.from(frames.keys()).forEach(detachFrame);
      [...afterDraws.keys()].forEach(dropAfterDraw);
      clearTimeout(startTimeout);
      cancelAnimationFrame(rafId);
      afterDraw?.disconnect();
      clearTimers();
      unwatch();
      worker?.terminate?.();
    };
  }

  private initCanvasMutationObserver(
    win: IWindow,
    blockClass: blockClass,
    blockSelector: string | null,
  ): void {
    this.startRAFTimestamping();
    this.startPendingCanvasMutationFlusher();

    const canvasContextReset = initCanvasContextObserver(
      win,
      blockClass,
      blockSelector,
      false,
    );
    const canvas2DReset = initCanvas2DMutationObserver(
      this.processMutation.bind(this),
      win,
      blockClass,
      blockSelector,
    );

    const canvasWebGL1and2Reset = initCanvasWebGLMutationObserver(
      this.processMutation.bind(this),
      win,
      blockClass,
      blockSelector,
    );

    this.resetObservers = () => {
      canvasContextReset();
      canvas2DReset();
      canvasWebGL1and2Reset();
    };
  }

  private startPendingCanvasMutationFlusher() {
    requestAnimationFrame(() => this.flushPendingCanvasMutations());
  }

  private startRAFTimestamping() {
    const setLatestRAFTimestamp = (timestamp: DOMHighResTimeStamp) => {
      this.rafStamps.latestId = timestamp;
      requestAnimationFrame(setLatestRAFTimestamp);
    };
    requestAnimationFrame(setLatestRAFTimestamp);
  }

  flushPendingCanvasMutations() {
    this.pendingCanvasMutations.forEach(
      (_values: canvasMutationCommand[], canvas: HTMLCanvasElement) => {
        const id = this.mirror.getId(canvas);
        this.flushPendingCanvasMutationFor(canvas, id);
      },
    );
    requestAnimationFrame(() => this.flushPendingCanvasMutations());
  }

  flushPendingCanvasMutationFor(canvas: HTMLCanvasElement, id: number) {
    if (this.frozen || this.locked) {
      return;
    }

    const valuesWithType = this.pendingCanvasMutations.get(canvas);
    if (!valuesWithType || id === -1) return;
    if (isCanvasMasked(canvas, this.maskSelector)) {
      this.pendingCanvasMutations.delete(canvas);
      return;
    }

    const values = valuesWithType.map((value) => {
      const { type, ...rest } = value;
      return rest;
    });
    const { type } = valuesWithType[0];

    this.mutationCb({ id, type, commands: values });

    this.pendingCanvasMutations.delete(canvas);
  }
}
