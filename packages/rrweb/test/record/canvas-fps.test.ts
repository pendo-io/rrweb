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

  it('captures every pre-existing WebGL canvas whose animation starts after recording', async () => {
    const ids = await page.evaluate(async () => {
      const gls = [0, 1].map(
        () =>
          document.body
            .appendChild(document.createElement('canvas'))
            .getContext('webgl')!,
      );
      (window as any).start({ initialSnapshotDelayMs: 0 });
      await new Promise((r) => setTimeout(r, 300));
      let n = 0;
      (function draw() {
        n++;
        gls.forEach((gl) => {
          gl.clearColor((n % 200) / 200, 0.5, 0, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        });
        requestAnimationFrame(draw);
      })();
      await new Promise((r) => setTimeout(r, 1500));
      const { mirror } = (window as any).rrweb.record;
      return gls.map((gl) => mirror.getId(gl.canvas));
    });

    expect(statuses()).toEqual([]);
    for (const id of ids)
      expect(frameIds().filter((f) => f === id).length).toBeGreaterThan(2);
  });

  it('captures a pre-existing WebGL canvas that only redraws outside animation frames, and keeps a static one unreadable', async () => {
    const ids = await page.evaluate(async () => {
      const [redrawn, still] = [0, 1].map(() => {
        const gl = document.body
          .appendChild(document.createElement('canvas'))
          .getContext('webgl')!;
        gl.clearColor(0.2, 0.5, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        return gl;
      });
      (window as any).start({ initialSnapshotDelayMs: 0 });
      await new Promise((r) => setTimeout(r, 600));
      for (let n = 1; n <= 6; n++) {
        redrawn.clearColor(n / 6, 0.5, 0, 1);
        redrawn.clear(redrawn.COLOR_BUFFER_BIT);
        await new Promise((r) => setTimeout(r, 330));
      }
      const { mirror } = (window as any).rrweb.record;
      return [redrawn, still].map((gl) => mirror.getId(gl.canvas));
    });

    expect(frameIds().filter((f) => f === ids[0]).length).toBeGreaterThan(2);
    expect(frameIds().filter((f) => f === ids[1])).toEqual([]);
  });

  it('learns a static WebGL context from before recording from its first picture, and never gives a context to a canvas without one', async () => {
    const result = await page.evaluate(() => {
      const win = window as any;
      const { getContext } = HTMLCanvasElement.prototype;
      const probes: string[] = [];
      HTMLCanvasElement.prototype.getContext = function (
        this: HTMLCanvasElement,
        ...args: Parameters<typeof getContext>
      ) {
        if (win.snapshotting && this.id) probes.push(`${this.id} ${args[0]}`);
        return getContext.apply(this, args);
      } as typeof getContext;
      const add = (id: string) =>
        Object.assign(
          document.body.appendChild(document.createElement('canvas')),
          { id, width: 40, height: 20 },
        );
      const draw = (gl: WebGLRenderingContext) => {
        gl.clearColor(0, 0.5, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      };
      draw(add('gl2').getContext('webgl2', { alpha: false })!);
      draw(add('gl1').getContext('webgl', { alpha: false })!);
      draw(add('clear').getContext('webgl2')!);
      add('2d').getContext('2d')!.fillRect(0, 0, 10, 10);
      add('none');
      return new Promise((resolve) =>
        setTimeout(() => {
          const { now } = performance;
          performance.now = () => 0;
          win.snapshotting = true;
          win.rrweb.record({
            emit: win.emit,
            recordCanvas: true,
            sampling: { canvas: 4 },
            dataURLOptions: { maxDimension: 480 },
            canvasOptions: { initialSnapshotDelayMs: 60_000 },
          });
          win.rrweb.record.takeFullSnapshot();
          win.snapshotting = false;
          performance.now = now;
          const tags = ['gl2', 'gl1', 'clear', '2d', 'none'].map(
            (id) => (document.getElementById(id) as any).__context ?? null,
          );
          const none = document.getElementById('none') as HTMLCanvasElement;
          resolve({ tags, probes, noneTakes2d: !!none.getContext('2d') });
        }, 200),
      );
    });

    expect(result).toEqual({
      tags: ['webgl2', 'webgl', null, null, null],
      probes: [
        ...['gl2 webgl2', 'gl2 webgl2', 'gl1 webgl2', 'gl1 webgl', 'gl1 webgl'],
        ...['2d webgl2', '2d webgl'],
        ...['gl2 webgl2', 'gl1 webgl', '2d webgl2', '2d webgl'],
      ],
      noneTakes2d: true,
    });
    await new Promise((r) => setTimeout(r, 100));
    const canvases = (n: any): any[] =>
      n.tagName === 'canvas'
        ? [n.attributes]
        : (n.childNodes ?? []).flatMap(canvases);
    const snapshot = events.find((e) => e.type === EventType.FullSnapshot)!;
    expect(
      canvases(snapshot.data.node).map(
        ({ id, rr_canvasStatus, rr_dataURL }) =>
          `${id}:${rr_canvasStatus ?? (rr_dataURL ? 'picture' : '-')}`,
      ),
    ).toEqual([
      'gl2:webgl-blank',
      'gl1:webgl-blank',
      'clear:-',
      '2d:picture',
      'none:-',
    ]);
  });

  it('keeps the first picture of an OffscreenCanvas placeholder', async () => {
    await page.evaluate(async () => {
      const canvas = document.body.appendChild(
        document.createElement('canvas'),
      );
      Object.assign(canvas, { width: 40, height: 20 });
      const ctx = canvas.transferControlToOffscreen().getContext('2d')!;
      ctx.fillStyle = '#f00';
      ctx.fillRect(0, 0, 40, 20);
      (window as any).rrweb.record({
        emit: (window as any).emit,
        recordCanvas: true,
        sampling: { canvas: 4 },
        dataURLOptions: { maxDimension: 480 },
        canvasOptions: { initialSnapshotDelayMs: 60_000 },
      });
      await new Promise((r) => setTimeout(r, 100));
      (window as any).rrweb.record.takeFullSnapshot();
      await new Promise((r) => setTimeout(r, 200));
    });
    const picture = (n: any): unknown[] =>
      n.tagName === 'canvas'
        ? [n.attributes.rr_dataURL ?? n.attributes.rr_canvasStatus ?? null]
        : (n.childNodes ?? []).flatMap(picture);
    const snapshot = events.filter((e) => e.type === EventType.FullSnapshot)[1];
    expect(picture(snapshot.data.node)).toEqual([
      expect.stringMatching(/^data:image\//),
    ]);
    expect(statuses()).toEqual([]);
  });

  it('samples a static WebGL canvas from before recording as unreadable WebGL', async () => {
    const skipBlank = await page.evaluate(async () => {
      const win = window as any;
      const sent: Record<string, boolean> = {};
      for (const alpha of [false, true]) {
        const canvas = document.body.appendChild(
          document.createElement('canvas'),
        );
        canvas.id = `alpha-${alpha}`;
        const gl = canvas.getContext('webgl2', { alpha })!;
        gl.clearColor(0, 0.5, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
      }
      await new Promise((r) => setTimeout(r, 200));
      const { now } = performance;
      performance.now = () => 0;
      win.rrweb.record({
        emit: win.emit,
        recordCanvas: true,
        sampling: { canvas: 4 },
        dataURLOptions: { maxDimension: 480 },
        canvasOptions: {
          initialSnapshotDelayMs: 0,
          workerFactory: () => ({
            postMessage: (m: any) => {
              if (m.kind !== 'encode') return;
              const id = win.rrweb.record.mirror.getNode(m.id).id;
              sent[id] = m.skipBlank;
              m.bitmap.close();
            },
            terminate: () => undefined,
          }),
        },
      });
      performance.now = now;
      await new Promise((r) => setTimeout(r, 600));
      return sent;
    });

    expect(skipBlank).toEqual({ 'alpha-false': true, 'alpha-true': false });
  });

  it('keeps the draw wrappers while a pre-existing unreadable context is on the page, then takes them off; later contexts still tagged', async () => {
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
      const keptWhileOnPage = !native();
      gl2.canvas.remove();
      gl.canvas.remove();
      await new Promise((r) => setTimeout(r, 600));
      return [wrappedAtStart, keptWhileOnPage, native()];
    });

    expect(result).toEqual([true, true, true]);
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

  it('sends no picture of an empty opaque WebGL read, only one webgl-blank', async () => {
    const ids = await page.evaluate(async () => {
      const paint = (gl: WebGLRenderingContext) => {
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.enable(gl.SCISSOR_TEST);
        gl.scissor(10, 10, 20, 20);
        gl.clearColor(1, 1, 1, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);
        gl.disable(gl.SCISSOR_TEST);
      };
      const { record } = (window as any).rrweb;
      performance.now = () => 0;
      record({
        emit: (window as any).emit,
        recordCanvas: true,
        sampling: { canvas: 4 },
        dataURLOptions: { maxDimension: 480 },
        canvasOptions: { forcePreserveDrawingBuffer: false },
      });
      const add = (id: string, attrs: WebGLContextAttributes) => {
        const canvas = document.createElement('canvas');
        Object.assign(canvas, { id, width: 200, height: 100 });
        document.body.appendChild(canvas);
        return canvas.getContext('webgl', attrs)!;
      };
      add('empty', { alpha: false });
      const dark = add('dark', { alpha: false });
      add('transparent', {});
      add('readable', { alpha: false, preserveDrawingBuffer: true }).clear(0);
      const read = window.createImageBitmap;
      (window as any).createImageBitmap = (c: any, ...a: any[]) => {
        if (c.id === 'dark') paint(dark);
        return read(c, ...a);
      };
      await new Promise((r) => setTimeout(r, 100));
      paint(dark);
      record.takeFullSnapshot();
      await new Promise((r) => setTimeout(r, 1500));
      return Object.fromEntries(
        ['empty', 'dark', 'transparent', 'readable'].map((id) => [
          record.mirror.getId(document.getElementById(id)),
          id,
        ]),
      );
    });

    const first: Record<string, unknown> = {};
    const walk = (n: any) => {
      if (n.tagName === 'canvas')
        first[n.attributes.id] =
          n.attributes.rr_canvasStatus ?? !!n.attributes.rr_dataURL;
      (n.childNodes ?? []).forEach(walk);
    };
    const snapshot = events.filter((e) => e.type === EventType.FullSnapshot)[1];
    walk(snapshot.data.node);
    events = events.slice(events.indexOf(snapshot));
    expect(first).toEqual({
      empty: 'webgl-blank',
      dark: true,
      transparent: 'webgl-blank',
      readable: true,
    });
    const frames = new Set(frameIds().map((id) => ids[id]));
    expect([...frames].sort()).toEqual(['dark', 'readable']);
    expect(
      statuses()
        .map((p) => `${ids[p.id]} ${p.reason}`)
        .sort(),
    ).toEqual(['empty webgl-blank', 'transparent webgl-blank']);
  });

  it.each([
    [2401, 1501, 753],
    [1201, 751, 377],
  ])(
    'sends a 1 px trace on black from an opaque WebGL canvas of %ix%i at y=%i',
    async (width, height, y) => {
      const id = await page.evaluate(
        async (width, height, y) => {
          const { record } = (window as any).rrweb;
          record({
            emit: (window as any).emit,
            recordCanvas: true,
            sampling: { canvas: 4 },
            dataURLOptions: {
              type: 'image/webp',
              quality: 0.4,
              maxDimension: 480,
            },
            canvasOptions: { forcePreserveDrawingBuffer: false },
          });
          const canvas = document.createElement('canvas');
          Object.assign(canvas, { width, height });
          document.body.appendChild(canvas);
          const gl = canvas.getContext('webgl', { alpha: false })!;
          const read = window.createImageBitmap;
          (window as any).createImageBitmap = (c: any, ...a: any[]) => {
            if (c === canvas) {
              gl.clearColor(0, 0, 0, 1);
              gl.clear(gl.COLOR_BUFFER_BIT);
              gl.enable(gl.SCISSOR_TEST);
              gl.scissor(0, y, width, 1);
              gl.clearColor(1, 1, 1, 1);
              gl.clear(gl.COLOR_BUFFER_BIT);
              gl.disable(gl.SCISSOR_TEST);
            }
            return read(c, ...a);
          };
          await new Promise((r) => setTimeout(r, 1500));
          return record.mirror.getId(canvas);
        },
        width,
        height,
        y,
      );
      expect(frameIds().filter((f) => f === id).length).toBeGreaterThan(0);
      expect(statuses()).toEqual([]);
    },
  );

  it('keeps sending an opaque WebGL canvas after it fades to black', async () => {
    const id = await page.evaluate(async () => {
      const { record } = (window as any).rrweb;
      record({
        emit: (window as any).emit,
        recordCanvas: true,
        sampling: { canvas: 4 },
        dataURLOptions: { maxDimension: 480 },
        canvasOptions: { forcePreserveDrawingBuffer: false },
      });
      const canvas = document.createElement('canvas');
      Object.assign(canvas, { width: 200, height: 100 });
      document.body.appendChild(canvas);
      const gl = canvas.getContext('webgl', { alpha: false })!;
      let level = 1;
      const read = window.createImageBitmap;
      (window as any).createImageBitmap = (c: any, ...a: any[]) => {
        if (c === canvas) {
          gl.clearColor(level / 2, level / 2, level, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        }
        return read(c, ...a);
      };
      await new Promise((r) => setTimeout(r, 800));
      level = 0;
      record.addCustomEvent('black', {});
      await new Promise((r) => setTimeout(r, 1200));
      return record.mirror.getId(canvas);
    });

    const black = events.findIndex(
      (e) => e.type === EventType.Custom && e.data.tag === 'black',
    );
    const framesIn = (list: eventWithTime[]) =>
      list.filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.CanvasMutation &&
          e.data.id === id,
      ).length;
    expect(framesIn(events.slice(0, black))).toBeGreaterThanOrEqual(1);
    expect(framesIn(events.slice(black))).toBe(1);
    expect(statuses()).toEqual([]);
  });

  describe('same-origin iframes', () => {
    const FRAME = '/html/blank.html';
    const setup = () =>
      page.evaluate(() => {
        const win = window as any;
        win.frame = (src: string, cls = '') =>
          new Promise<HTMLIFrameElement>((resolve) => {
            const f = document.createElement('iframe');
            f.className = cls;
            f.src = src;
            f.addEventListener('load', () => resolve(f));
            document.body.appendChild(f);
          });
        win.once = (doc: Document, ctx = 'webgl2', attrs?: object) => {
          const canvas = doc.body.appendChild(doc.createElement('canvas'));
          Object.assign(canvas, { width: 120, height: 60 });
          const gl = canvas.getContext(ctx, attrs) as WebGL2RenderingContext;
          gl.clearColor(0.2, 0.6, 0.3, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
          return canvas;
        };
        win.layers = (fn: any) => {
          let n = 0;
          for (let f = fn; f?.__rrweb_original__; f = f.__rrweb_original__) n++;
          return n;
        };
      });
    const framesOf = (id: number) => frameIds().filter((f) => f === id).length;

    it('captures a static WebGL canvas created in an iframe after recording', async () => {
      await setup();
      const id = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 200));
        const canvas = win.once(f.contentDocument);
        await new Promise((r) => setTimeout(r, 1500));
        return win.rrweb.record.mirror.getId(canvas);
      }, FRAME);

      expect(framesOf(id)).toBe(1);
      expect(statuses()).toEqual([]);
    });

    it('captures a static WebGL canvas in an iframe added after recording', async () => {
      await setup();
      const id = await page.evaluate(async (src) => {
        const win = window as any;
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 200));
        const f = await win.frame(src);
        await new Promise((r) => setTimeout(r, 200));
        const canvas = win.once(f.contentDocument, 'webgl');
        await new Promise((r) => setTimeout(r, 1500));
        return win.rrweb.record.mirror.getId(canvas);
      }, FRAME);

      expect(framesOf(id)).toBe(1);
      expect(statuses()).toEqual([]);
    });

    it('reports an iframe WebGL canvas that reads blank once, with its context', async () => {
      await setup();
      await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        win.start({
          initialSnapshotDelayMs: 100,
          forcePreserveDrawingBuffer: false,
        });
        await new Promise((r) => setTimeout(r, 200));
        win.once(f.contentDocument);
        await new Promise((r) => setTimeout(r, 1500));
      }, FRAME);

      expect(frameIds()).toEqual([]);
      expect(statuses()).toMatchObject([
        { status: 'unreadable', reason: 'webgl-blank', context: 'webgl2' },
      ]);
    });

    it('learns a pre-existing iframe canvas from its first draw after attach', async () => {
      await setup();
      const result = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        const canvas = f.contentDocument.body.appendChild(
          f.contentDocument.createElement('canvas'),
        );
        const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 200));
        const wrapped =
          !!f.contentWindow.WebGL2RenderingContext.prototype.clear
            .__rrweb_original__;
        gl.clear(gl.COLOR_BUFFER_BIT);
        await new Promise((r) => setTimeout(r, 300));
        return [wrapped, (canvas as any).__context];
      }, FRAME);

      expect(result).toEqual([true, 'webgl2']);
    });

    it('removes the iframe tagger once every canvas has a known context', async () => {
      await setup();
      const wrapped = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        const canvas = f.contentDocument.body.appendChild(
          f.contentDocument.createElement('canvas'),
        );
        const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 200));
        const proto = f.contentWindow.WebGL2RenderingContext.prototype;
        const before = !!proto.clear.__rrweb_original__;
        gl.clear(gl.COLOR_BUFFER_BIT);
        await new Promise((r) => setTimeout(r, 800));
        return [before, !!proto.clear.__rrweb_original__];
      }, FRAME);

      expect(wrapped).toEqual([true, false]);
    });

    it('unpatches the iframe window on stopCanvas', async () => {
      await setup();
      const result = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        const w = f.contentWindow;
        const canvas = f.contentDocument.body.appendChild(
          f.contentDocument.createElement('canvas'),
        );
        canvas.getContext('webgl2');
        const { getContext } = w.HTMLCanvasElement.prototype;
        const { clear } = w.WebGL2RenderingContext.prototype;
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 100));
        const during = [
          w.HTMLCanvasElement.prototype.getContext !== getContext,
          w.WebGL2RenderingContext.prototype.clear !== clear,
        ];
        win.rrweb.record.stopCanvas();
        return [
          during,
          w.HTMLCanvasElement.prototype.getContext === getContext,
          w.WebGL2RenderingContext.prototype.clear === clear,
        ];
      }, FRAME);

      expect(result).toEqual([[true, true], true, true]);
    });

    it('keeps a wrapper another script added over the tagger after stopCanvas', async () => {
      await setup();
      const result = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        const w = f.contentWindow;
        f.contentDocument.body.appendChild(
          f.contentDocument.createElement('canvas'),
        );
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 100));
        const proto = w.WebGL2RenderingContext.prototype;
        const ours = proto.clear;
        const theirs = function (this: unknown, ...a: unknown[]) {
          return ours.apply(this, a);
        };
        proto.clear = theirs;
        win.rrweb.record.stopCanvas();
        return proto.clear === theirs;
      }, FRAME);

      expect(result).toBe(true);
    });

    it.each(['stopCanvas', 'iframe removal', 'a new full snapshot'])(
      'keeps a getContext wrapper the page added over ours after %s',
      async (how) => {
        await setup();
        const result = await page.evaluate(
          async ([src, how]) => {
            const win = window as any;
            const f = await win.frame(src);
            win.start({ initialSnapshotDelayMs: 100 });
            await new Promise((r) => setTimeout(r, 100));
            const wins =
              how === 'stopCanvas' ? [f.contentWindow, win] : [f.contentWindow];
            const kept = wins.map((w: any) => {
              const proto = w.HTMLCanvasElement.prototype;
              const ours = proto.getContext;
              const theirs = function (this: unknown, ...a: unknown[]) {
                return ours.apply(this, a);
              };
              proto.getContext = theirs;
              return () => proto.getContext === theirs;
            });
            if (how === 'stopCanvas') win.rrweb.record.stopCanvas();
            else if (how === 'iframe removal') f.remove();
            else win.rrweb.record.takeFullSnapshot();
            await new Promise((r) => setTimeout(r, 800));
            const fresh = (how === 'stopCanvas' ? wins : []).map((w: any) => {
              const canvas = w.document.createElement('canvas');
              const gl = canvas.getContext('webgl');
              return [
                gl.getContextAttributes().preserveDrawingBuffer,
                '__context' in canvas,
              ];
            });
            return [kept.map((k) => k()), fresh];
          },
          [FRAME, how],
        );

        expect(result).toEqual(
          how === 'stopCanvas'
            ? [[true, true], Array(2).fill([false, false])]
            : [[true], []],
        );
      },
    );

    it('unpatches an iframe that is removed', async () => {
      await setup();
      const result = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        const proto = f.contentWindow.HTMLCanvasElement.prototype;
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 100));
        const during = !!proto.getContext.__rrweb_original__;
        f.remove();
        await new Promise((r) => setTimeout(r, 800));
        return [during, !!proto.getContext.__rrweb_original__];
      }, FRAME);

      expect(result).toEqual([true, false]);
    });

    it('patches a navigated iframe again and captures its canvas', async () => {
      await setup();
      const result = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 200));
        const oldProto = f.contentWindow.HTMLCanvasElement.prototype;
        await new Promise((r) => {
          f.addEventListener('load', r, { once: true });
          f.src = `${src}?next`;
        });
        await new Promise((r) => setTimeout(r, 200));
        const patched =
          !!f.contentWindow.HTMLCanvasElement.prototype.getContext
            .__rrweb_original__;
        const canvas = win.once(f.contentDocument);
        await new Promise((r) => setTimeout(r, 1500));
        return [
          patched,
          !!oldProto.getContext.__rrweb_original__,
          win.rrweb.record.mirror.getId(canvas),
        ];
      }, FRAME);

      expect(result.slice(0, 2)).toEqual([true, false]);
      expect(framesOf(result[2] as number)).toBe(1);
    });

    it('patches an iframe window once however often it is serialized', async () => {
      await setup();
      const layers = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        win.start({ initialSnapshotDelayMs: 100 });
        await new Promise((r) => setTimeout(r, 100));
        win.rrweb.record.takeFullSnapshot();
        await new Promise((r) => setTimeout(r, 100));
        win.rrweb.record.takeFullSnapshot();
        await new Promise((r) => setTimeout(r, 100));
        const proto = f.contentWindow.HTMLCanvasElement.prototype;
        return win.layers(proto.getContext);
      }, FRAME);

      expect(layers).toBe(1);
    });

    it('leaves cross-origin and blocked iframes alone and still records the page', async () => {
      await setup();
      const result = await page.evaluate(
        async (src, cross) => {
          const win = window as any;
          const blocked = await win.frame(src, 'rr-block');
          const other = await win.frame(cross);
          const proto = blocked.contentWindow.HTMLCanvasElement.prototype;
          win.start({ initialSnapshotDelayMs: 100 });
          await new Promise((r) => setTimeout(r, 200));
          const canvas = win.once(document);
          await new Promise((r) => setTimeout(r, 1500));
          return [
            !!proto.getContext.__rrweb_original__,
            other.contentDocument === null,
            win.rrweb.record.mirror.getId(canvas),
          ];
        },
        FRAME,
        `${getServerURL(server).replace('localhost', '127.0.0.1')}${FRAME}`,
      );

      expect(result.slice(0, 2)).toEqual([false, true]);
      expect(framesOf(result[2] as number)).toBe(1);
    });

    it('does not patch iframes when canvas commands are recorded', async () => {
      await setup();
      const patched = await page.evaluate(async (src) => {
        const win = window as any;
        const f = await win.frame(src);
        win.rrweb.record({
          emit: win.emit,
          recordCanvas: true,
          sampling: { canvas: 'all' },
        });
        const proto = f.contentWindow.HTMLCanvasElement.prototype;
        return !!proto.getContext.__rrweb_original__;
      }, FRAME);

      expect(patched).toBe(false);
    });
  });
});
