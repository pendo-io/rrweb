import type { ICanvas } from 'rrweb-snapshot';
import type { blockClass, IWindow, listenerHandler } from '@rrweb/types';
import { isBlocked } from '../../../utils';
import { patch } from '@rrweb/utils';

function getNormalizedContextName(contextType: string) {
  return contextType === 'experimental-webgl' ? 'webgl' : contextType;
}

export default function initCanvasContextObserver(
  win: IWindow,
  blockClass: blockClass,
  blockSelector: string | null,
  setPreserveDrawingBufferToTrue: boolean,
): listenerHandler {
  const handlers: listenerHandler[] = [];
  let stopped = false;
  try {
    const restoreHandler = patch(
      win.HTMLCanvasElement.prototype,
      'getContext',
      function (
        original: (
          this: ICanvas | HTMLCanvasElement,
          contextType: string,
          ...args: Array<unknown>
        ) => void,
      ) {
        return function (
          this: ICanvas | HTMLCanvasElement,
          contextType: string,
          ...args: Array<unknown>
        ) {
          if (!stopped && !isBlocked(this, blockClass, blockSelector, true)) {
            const ctxName = getNormalizedContextName(contextType);
            if (!('__context' in this)) (this as ICanvas).__context = ctxName;

            if (
              setPreserveDrawingBufferToTrue &&
              ['webgl', 'webgl2'].includes(ctxName)
            ) {
              if (args[0] && typeof args[0] === 'object') {
                const contextAttributes = args[0] as WebGLContextAttributes;
                if (!contextAttributes.preserveDrawingBuffer) {
                  contextAttributes.preserveDrawingBuffer = true;
                }
              } else {
                args.splice(0, 1, {
                  preserveDrawingBuffer: true,
                });
              }
            }
          }
          return original.apply(this, [contextType, ...args]);
        };
      },
    );
    const proto = win.HTMLCanvasElement.prototype;
    const wrapped = proto['getContext'];
    handlers.push(() => {
      stopped = true;
      if (proto.getContext === wrapped) restoreHandler();
    });
  } catch {
    console.error('failed to patch HTMLCanvasElement.prototype.getContext');
  }
  return () => {
    handlers.forEach((h) => h());
  };
}

type DueCanvas = ICanvas & { __rrwebDue?: boolean };

const GL_TAGGER_MAX_MS = 10_000;
const GL_PENDING_MAX_MS = 60_000;
const GL_DRAWS = ['clear', 'drawArrays', 'drawElements'];
const GL2_DRAWS = [
  ...GL_DRAWS,
  'drawArraysInstanced',
  'drawElementsInstanced',
  'drawRangeElements',
];

export function initWebGLContextTagger(
  win: IWindow,
  draw?: {
    onDraw: (canvas: HTMLCanvasElement) => void;
    isUnreadable: (canvas: HTMLCanvasElement) => boolean;
  },
): {
  check: listenerHandler;
  reset: listenerHandler;
  arm: (canvas: HTMLCanvasElement) => void;
} {
  let initial = Array.from(win.document.querySelectorAll('canvas'));
  let pending = initial.filter((canvas) => !('__context' in canvas));
  const handlers: listenerHandler[] = [];
  let tagging = !!pending.length;
  let active = tagging || (!!draw && !!initial.length);
  const targets: Array<[string, { prototype: object } | undefined, string[]]> =
    [
      ['webgl', win.WebGLRenderingContext, GL_DRAWS],
      ['webgl2', win.WebGL2RenderingContext, GL2_DRAWS],
    ];
  for (const [ctxName, ctor, methods] of targets) {
    if (!ctor || !active) continue;
    const proto = ctor.prototype as Record<string, unknown>;
    for (const method of methods) {
      const restore = patch(proto, method, function (original) {
        return function (this: WebGLRenderingContext, ...args: Array<unknown>) {
          const canvas = this.canvas as HTMLCanvasElement;
          if (tagging && !('__context' in canvas)) {
            (canvas as ICanvas).__context = ctxName;
          }
          if ((canvas as DueCanvas).__rrwebDue) {
            (canvas as DueCanvas).__rrwebDue = false;
            queueMicrotask(() => draw?.onDraw(canvas));
          }
          return (original as (...a: unknown[]) => unknown).apply(this, args);
        };
      });
      const wrapped = proto[method];
      handlers.push(() => proto[method] === wrapped && restore());
    }
  }
  const reset = () => {
    active = tagging = false;
    initial.forEach((c) => delete (c as DueCanvas).__rrwebDue);
    initial = [];
    clearTimeout(timer);
    clearTimeout(cap);
    pending = [];
    handlers.splice(0).forEach((h) => h());
  };
  const keeps = () => !!draw && initial.some((c) => draw.isUnreadable(c));
  const settle = () => {
    pending = pending.filter((c) => !('__context' in c) && c.isConnected);
    if (draw && pending.length) return;
    tagging = false;
    if (!keeps()) reset();
  };
  const timer = tagging ? setTimeout(settle, GL_TAGGER_MAX_MS) : undefined;
  const cap =
    tagging && draw
      ? setTimeout(() => {
          pending = [];
          settle();
        }, GL_PENDING_MAX_MS)
      : undefined;
  const check = () => {
    if (!active) return;
    initial = initial.filter((c) => c.isConnected);
    if (!tagging) return keeps() || reset();
    pending = pending.filter((c) => !('__context' in c) && c.isConnected);
    if (!pending.length) {
      clearTimeout(timer);
      settle();
    }
  };
  const arm = (canvas: HTMLCanvasElement) => {
    if (active && initial.includes(canvas))
      (canvas as DueCanvas).__rrwebDue = true;
  };
  return { check, reset, arm };
}
