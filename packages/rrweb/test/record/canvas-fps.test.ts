import type * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import {
  CANVAS_STATUS_TAG,
  CANVAS_WORKER_TAG,
  EventType,
  IncrementalSource,
  type eventWithTime,
} from '@rrweb/types';
import { getServerURL, launchPuppeteer, startServer } from '../utils';

describe('record canvas FPS', () => {
  vi.setConfig({ testTimeout: 20_000 });
  let server: http.Server;
  let browser: puppeteer.Browser;
  let page: puppeteer.Page;
  let events: eventWithTime[];
  let errors: Error[];

  const statuses = () =>
    events.flatMap((e) =>
      e.type === EventType.Custom && e.data.tag === CANVAS_STATUS_TAG
        ? [e.data.payload]
        : [],
    );
  const workerReports = () =>
    events.flatMap((e) =>
      e.type === EventType.Custom && e.data.tag === CANVAS_WORKER_TAG
        ? [{ index: events.indexOf(e), payload: e.data.payload }]
        : [],
    );
  const frameIds = () =>
    events.flatMap((e) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.CanvasMutation
        ? [e.data.id]
        : [],
    );

  beforeAll(async () => {
    server = await startServer();
    browser = await launchPuppeteer();
  });
  afterAll(async () => {
    await browser.close();
    server.close();
  });
  beforeEach(async () => {
    [events, errors] = [[], []];
    page = await browser.newPage();
    page.on('pageerror', (e) => errors.push(e));
    await page.goto(`${getServerURL(server)}/html/blank.html`);
    await page.addScriptTag({
      path: path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
    });
    await page.exposeFunction('emit', (e: eventWithTime) => events.push(e));
    await page.evaluate(() => {
      const win = window as any;
      win.start = (canvasOptions: object) =>
        win.rrweb.record({
          emit: win.emit,
          recordCanvas: true,
          sampling: { canvas: 4 },
          canvasOptions,
        });
    });
  });
  afterEach(async () => {
    expect(errors).toEqual([]);
    await page.close();
  });

  it('reports a WebGL canvas created before recording once and never clears it', async () => {
    const result = await page.evaluate(async () => {
      const canvas = document.body.appendChild(
        document.createElement('canvas'),
      );
      const gl = canvas.getContext('webgl')!;
      const { clear } = WebGLRenderingContext.prototype;
      let clears = 0;
      WebGLRenderingContext.prototype.clear = function (mask) {
        clears++;
        return clear.call(this, mask);
      };
      (window as any).start({ initialSnapshotDelayMs: 300 });
      gl.clear(gl.COLOR_BUFFER_BIT);
      await new Promise((r) => setTimeout(r, 1500));
      return [clears, gl.getContextAttributes()!.preserveDrawingBuffer];
    });

    expect(result).toEqual([1, false]);
    expect(frameIds()).toEqual([]);
    expect(statuses()).toMatchObject([
      { status: 'unreadable', reason: 'webgl-blank', context: 'webgl' },
    ]);
  });

  it('takes the draw wrappers off once pre-existing contexts are tagged; later contexts still tagged', async () => {
    const result = await page.evaluate(async () => {
      const native = () =>
        [WebGLRenderingContext, WebGL2RenderingContext].every((c) =>
          ['clear', 'drawArrays', 'drawElements'].every((m) =>
            String((c.prototype as any)[m]).includes('[native code]'),
          ),
        );
      const gl2 = document.body
        .appendChild(document.createElement('canvas'))
        .getContext('webgl2')!;
      (window as any).start({ forcePreserveDrawingBuffer: false });
      const wrappedAtStart = !native();
      gl2.clear(gl2.COLOR_BUFFER_BIT);
      await new Promise((r) => setTimeout(r, 600));
      const gl = document.body
        .appendChild(document.createElement('canvas'))
        .getContext('webgl')!;
      gl.clear(gl.COLOR_BUFFER_BIT);
      await new Promise((r) => setTimeout(r, 600));
      return [wrappedAtStart, native()];
    });

    expect(result).toEqual([true, true]);
    expect(statuses().map((s) => [s.reason, s.context])).toEqual([
      ['webgl-blank', 'webgl2'],
      ['webgl-blank', 'webgl'],
    ]);
  });

  it('does not keep canvases from record() alive once removed or stopped', async () => {
    const gc = async () => {
      const cdp = await page.target().createCDPSession();
      await cdp.send('HeapProfiler.collectGarbage');
      await cdp.detach();
    };
    const alive = () =>
      page.evaluate(() =>
        (window as any).refs.map((r: { deref(): unknown }) => !!r.deref()),
      );
    await page.evaluate(async () => {
      const win = window as any;
      const [a, b] = [0, 1].map(() =>
        document.body.appendChild(document.createElement('canvas')),
      );
      a.className = 'rr-block';
      win.refs = [a, b].map((c) => new win.WeakRef(c));
      win.stop = win.start();
      await new Promise((r) => setTimeout(r, 300));
      b.remove();
      await new Promise((r) => setTimeout(r, 600));
    });
    await gc();
    expect(await alive()).toEqual([true, false]);
    await page.evaluate(async () => {
      document.querySelector('canvas')!.remove();
      await new Promise((r) => setTimeout(r));
      (window as any).stop();
      await new Promise((r) => setTimeout(r, 600));
    });
    await gc();
    expect(await alive()).toEqual([false, false]);
  });

  it('keeps a draw wrapper added after ours on stopCanvas', async () => {
    const result = await page.evaluate(() => {
      document.body.appendChild(document.createElement('canvas'));
      (window as any).start();
      const proto = WebGL2RenderingContext.prototype;
      const ours = proto.drawArrays;
      let calls = 0;
      const lib: typeof ours = function (this: WebGL2RenderingContext, ...a) {
        calls++;
        return ours.apply(this, a);
      };
      proto.drawArrays = lib;
      (window as any).rrweb.record.stopCanvas();
      const gl = document.createElement('canvas').getContext('webgl2')!;
      gl.drawArrays(gl.TRIANGLES, 0, 0);
      return [
        proto.drawArrays === lib,
        calls,
        String(proto.clear).includes('[native code]'),
      ];
    });
    expect(result).toEqual([true, 1, true]);
  });

  it.each([
    [{}, true],
    [{ forcePreserveDrawingBuffer: false }, false],
  ])('canvasOptions %j -> preserveDrawingBuffer %s', async (options, value) => {
    const preserve = await page.evaluate((canvasOptions) => {
      (window as any).start(canvasOptions);
      const gl = document.createElement('canvas').getContext('webgl')!;
      return gl.getContextAttributes()!.preserveDrawingBuffer;
    }, options);
    expect(preserve).toBe(value);
  });

  it('reports a tainted canvas, keeps the others, and stops on stopCanvas', async () => {
    const { port } = server.address() as AddressInfo;
    await page.evaluate(async (src) => {
      (window as any).start();
      const [tainted, plain] = [0, 1].map(() =>
        document.body.appendChild(document.createElement('canvas')),
      );
      const ctx = plain.getContext('2d')!;
      const image = new Image();
      image.src = src;
      await image.decode();
      tainted.getContext('2d')!.drawImage(image, 0, 0);
      setInterval(() => ctx.fillRect(Math.random() * 300, 0, 10, 10), 50);
    }, `http://127.0.0.1:${port}/html/assets/robot.png`);
    await page.waitForTimeout(1500);

    const [status, ...rest] = statuses();
    expect(rest).toEqual([]);
    expect(status).toMatchObject({ status: 'unreadable', reason: 'tainted' });
    const frames = frameIds();
    expect(frames.length).toBeGreaterThan(2);
    expect(frames).not.toContain(status.id);

    await page.evaluate(() => {
      const { record } = (window as any).rrweb;
      record.stopCanvas();
      record.stopCanvas();
    });
    await page.waitForTimeout(100);
    const sent = frameIds().length;
    await page.evaluate(() => document.body.append('still recording'));
    await page.waitForTimeout(800);
    expect(frameIds()).toHaveLength(sent);
    expect(events.at(-1)).toMatchObject({
      type: EventType.IncrementalSnapshot,
      data: { source: IncrementalSource.Mutation },
    });
  });

  it('gives a tainted canvas slot to one left out by maxCanvases', async () => {
    const { port } = server.address() as AddressInfo;
    await page.evaluate(async (src) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      const canvases = Array.from({ length: 8 }, () =>
        document.body.appendChild(document.createElement('canvas')),
      );
      canvases[0].getContext('2d')!.drawImage(image, 0, 0);
      canvases
        .slice(1)
        .forEach((c) => c.getContext('2d')!.fillRect(0, 0, 9, 9));
      (window as any).start();
    }, `http://127.0.0.1:${port}/html/assets/robot.png`);
    await page.waitForTimeout(1500);

    const sent = statuses().map((s) => [s.id, s.reason ?? s.status]);
    const left = sent.filter(([, r]) => r === 'limit').map(([id]) => id);
    const tainted = sent.find(([, r]) => r === 'tainted')![0];
    expect(left).toHaveLength(3);
    expect(sent).toEqual([
      ...left.map((id) => [id, 'limit']),
      [tainted, 'tainted'],
      [left[0], 'readable'],
    ]);
    const frames = new Set(frameIds());
    expect(frames.size).toBe(5);
    expect(frames).toContain(left[0]);
    expect([tainted, ...left.slice(1)].some((id) => frames.has(id))).toBe(
      false,
    );
  });

  it.each([
    ['before record()', true, false],
    ['before a checkout', false, true],
    ['before its mutation is serialized', false, false],
  ])(
    'reports a canvas tainted %s and keeps recording',
    async (_, before, checkout) => {
      const { port } = server.address() as AddressInfo;
      await page.evaluate(
        async (src, before, checkout) => {
          const image = new Image();
          image.src = src;
          await image.decode();
          const taint = (canvas: HTMLCanvasElement) =>
            canvas.getContext('2d')!.drawImage(image, 0, 0);
          const canvas = document.body.appendChild(
            document.createElement('canvas'),
          );
          if (before) taint(canvas);
          (window as any).start();
          if (checkout) {
            taint(canvas);
            (window as any).rrweb.record.takeFullSnapshot();
          } else if (!before) {
            taint(document.body.appendChild(document.createElement('canvas')));
          }
          document.body.append('still recording');
        },
        `http://127.0.0.1:${port}/html/assets/robot.png`,
        before,
        checkout,
      );
      await page.waitForTimeout(800);

      expect(
        events.filter((e) => e.type === EventType.FullSnapshot),
      ).toHaveLength(checkout ? 2 : 1);
      expect(JSON.stringify(events)).toContain('still recording');
      const last = (match: (e: eventWithTime) => boolean) =>
        events.findLastIndex(match);
      expect(
        last(
          (e) =>
            e.type === EventType.Custom && e.data.tag === CANVAS_STATUS_TAG,
        ),
      ).toBeGreaterThan(last((e) => e.type === EventType.FullSnapshot));
      expect(statuses().at(-1)).toMatchObject({
        status: 'unreadable',
        reason: 'tainted',
      });
    },
  );

  it('stops canvas pixels in later full snapshots and added canvases after stopCanvas', async () => {
    const dataURLEvents = () =>
      events.filter((e) => JSON.stringify(e).includes('rr_dataURL')).length;
    await page.evaluate(() => {
      const drawn = () => {
        const canvas = document.createElement('canvas');
        canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
        return canvas;
      };
      document.body.appendChild(drawn());
      const { record } = (window as any).rrweb;
      (window as any).start();
      record.takeFullSnapshot();
      record.stopCanvas();
      record.takeFullSnapshot();
      document.body.appendChild(drawn());
    });
    await page.waitForTimeout(300);
    const fullSnapshots = events.filter(
      (e) => e.type === EventType.FullSnapshot,
    );
    expect(fullSnapshots).toHaveLength(3);
    expect(JSON.stringify(fullSnapshots[1])).toContain('rr_dataURL');
    expect(JSON.stringify(fullSnapshots[2])).not.toContain('rr_dataURL');
    expect(dataURLEvents()).toBe(2);
  });

  it.each([true, false])(
    'reports recording on the main thread once, after the first full snapshot (worker blocked: %s)',
    async (blocked) => {
      await page.evaluate((blocked) => {
        const canvas = document.body.appendChild(
          document.createElement('canvas'),
        );
        const ctx = canvas.getContext('2d')!;
        setInterval(() => ctx.fillRect(Math.random() * 300, 0, 10, 10), 50);
        (window as any).start(
          blocked
            ? {
                workerFactory: () => {
                  throw new DOMException('blocked', 'SecurityError');
                },
              }
            : {},
        );
        (window as any).rrweb.record.takeFullSnapshot();
      }, blocked);
      await page.waitForTimeout(1500);

      expect(frameIds().length).toBeGreaterThan(0);
      expect(workerReports()).toEqual(
        blocked
          ? [
              {
                index:
                  events.findIndex((e) => e.type === EventType.FullSnapshot) +
                  1,
                payload: { status: 'main-thread', reason: 'unavailable' },
              },
            ]
          : [],
      );
    },
  );
});
