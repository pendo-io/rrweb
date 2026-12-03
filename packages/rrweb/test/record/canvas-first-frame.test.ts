import type * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import {
  EventType,
  type eventWithTime,
  type serializedNodeWithId,
} from '@rrweb/types';
import { getServerURL, launchPuppeteer, startServer } from '../utils';

describe('record canvas first frame', () => {
  vi.setConfig({ testTimeout: 20_000 });
  let server: http.Server;
  let browser: puppeteer.Browser;
  let page: puppeteer.Page;
  let events: eventWithTime[];

  const canvasAttributes = (node: serializedNodeWithId): object[] =>
    'childNodes' in node
      ? [
          ...('tagName' in node && node.tagName === 'canvas'
            ? [node.attributes]
            : []),
          ...node.childNodes.flatMap(canvasAttributes),
        ]
      : [];

  beforeAll(async () => {
    server = await startServer();
    browser = await launchPuppeteer();
  });
  afterAll(async () => {
    await browser.close();
    server.close();
  });
  beforeEach(async () => {
    events = [];
    page = await browser.newPage();
    await page.goto(`${getServerURL(server)}/html/blank.html`);
    await page.addScriptTag({
      path: path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
    });
    await page.exposeFunction('emit', (e: eventWithTime) => events.push(e));
  });
  afterEach(() => page.close());

  for (const fps of [undefined, 2]) {
    it(`keeps the first frame unobserved, records pre-attach state, defers over budget (fps ${fps})`, async () => {
      const { port } = server.address() as AddressInfo;
      const reads = await page.evaluate(
        async (src, fps) => {
          const add = (id: string, width = 300, height = 150) => {
            const canvas = document.createElement('canvas');
            Object.assign(canvas, { id, width, height });
            return document.body.appendChild(canvas);
          };
          add('big', 2000, 1000).getContext('2d')!.fillRect(0, 0, 2000, 1000);
          const image = new Image();
          image.src = src;
          await image.decode();
          add('tainted').getContext('2d')!.drawImage(image, 0, 0);
          const reads: string[] = [];
          const { toDataURL } = HTMLCanvasElement.prototype;
          HTMLCanvasElement.prototype.toDataURL = function (...args) {
            if (this.isConnected) reads.push(this.id);
            return toDataURL.apply(this, args);
          };
          performance.now = () => 0;
          const { record } = (window as any).rrweb;
          record({
            emit: (window as any).emit,
            recordCanvas: true,
            sampling: fps && { canvas: fps },
            dataURLOptions: {
              type: 'image/webp',
              quality: 0.4,
              maxDimension: 480,
            },
            canvasOptions: { forcePreserveDrawingBuffer: false },
          });
          add('map').getContext('webgl');
          const late = document.createElement('canvas');
          late.getContext('2d')!.scale(2, 2);
          document.body.appendChild(late).id = 'late';
          const proto = CanvasRenderingContext2D.prototype as any;
          const draw = proto.drawImage;
          proto.drawImage = function (this: any, ...a: any[]) {
            return draw.apply(this, a);
          };
          await new Promise((r) => setTimeout(r, 200));
          let now = 0;
          performance.now = () => (now += 40);
          record.takeFullSnapshot();
          await new Promise((r) => setTimeout(r, 200));
          return reads;
        },
        `http://127.0.0.1:${port}/html/assets/robot.png`,
        fps,
      );

      expect(reads).toEqual([]);
      const checkout = events.flatMap((e) =>
        e.type === EventType.FullSnapshot
          ? [canvasAttributes(e.data.node)]
          : [],
      )[1];
      expect(checkout).toEqual([
        expect.objectContaining({ id: 'big', rr_dataURL: expect.any(String) }),
        expect.objectContaining({ id: 'tainted', rr_canvasStatus: 'deferred' }),
        expect.objectContaining({ id: 'map', rr_canvasStatus: 'deferred' }),
        expect.objectContaining({ id: 'late', rr_canvasStatus: 'deferred' }),
      ]);
      const calls = events.flatMap((e: any) =>
        (e.data.commands ?? []).map((c: any) => c.property),
      );
      expect(calls).toEqual(fps ? expect.any(Array) : ['scale']);
    });
  }

  const recordCanvases = (
    options: object,
    setup: string,
    after = '',
  ): Promise<{
    reads: string[];
    sampled: string[];
    snapshots: Record<string, unknown>[][];
  }> =>
    page
      .evaluate(
        async (options, setup, after) => {
          const reads: string[] = [];
          const sampled: string[] = [];
          const bitmap = window.createImageBitmap;
          (window as any).createImageBitmap = (source: any, ...rest: any[]) => {
            sampled.push(source.id);
            return (bitmap as any)(source, ...rest);
          };
          const proto = CanvasRenderingContext2D.prototype;
          const { drawImage } = proto;
          proto.drawImage = function (this: any, source: any, ...rest: any[]) {
            if (source.isConnected !== false && source.id)
              reads.push(source.id);
            return (drawImage as any).call(this, source, ...rest);
          } as any;
          const { toDataURL } = HTMLCanvasElement.prototype;
          HTMLCanvasElement.prototype.toDataURL = function (...args) {
            if (this.isConnected) reads.push(this.id);
            return toDataURL.apply(this, args);
          };
          const add = (id: string, parent: Node = document.body) => {
            const canvas = document.createElement('canvas');
            canvas.id = id;
            canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
            return parent.appendChild(canvas);
          };
          const wait = () => new Promise((r) => setTimeout(r, 100));
          await new Function(
            'add',
            'wait',
            `return (async () => {${setup}})()`,
          )(add, wait);
          performance.now = () => 0;
          const { record } = (window as any).rrweb;
          record({
            emit: (window as any).emit,
            recordCanvas: true,
            ...options,
          });
          await new Function(
            'add',
            'wait',
            'sampled',
            `return (async () => {${after}})()`,
          )(add, wait, sampled);
          await wait();
          return { reads, sampled, snapshots: [] };
        },
        options,
        setup,
        after,
      )
      .then(({ reads, sampled }) => ({
        reads,
        sampled,
        snapshots: events.flatMap((e: any) =>
          e.type === EventType.FullSnapshot
            ? [canvasAttributes(e.data.node)]
            : e.data?.adds
            ? [e.data.adds.flatMap((a: any) => canvasAttributes(a.node))]
            : [],
        ) as Record<string, unknown>[][],
      }));

  const pictured = (canvases: Record<string, unknown>[]) =>
    canvases.filter((c) => c.rr_dataURL).map((c) => c.id);
  const limited = (canvases: Record<string, unknown>[]) =>
    canvases.filter((c) => c.rr_canvasStatus === 'limit').map((c) => c.id);
  const ids = (from: number, to: number) =>
    Array.from({ length: to - from }, (_, i) => `c${from + i}`);
  const firstFrame = {
    sampling: { canvas: 20 },
    dataURLOptions: { type: 'image/webp', quality: 0.4, maxDimension: 480 },
  };
  const eight = `
    add('blocked').className = 'rr-block';
    Object.assign(document.body.appendChild(document.createElement('canvas')), {
      id: 'empty',
      width: 0,
    });
    for (let i = 0; i < 8; i++) add('c' + i);`;

  it('takes first pictures of the first maxCanvases canvases in DOM order', async () => {
    const { reads, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      eight,
      `add('late'); await wait();
       window.rrweb.record.takeFullSnapshot();`,
    );
    const [first, late, checkout] = snapshots;
    expect(pictured(first)).toEqual(ids(0, 5));
    expect(limited(first)).toEqual(ids(5, 8));
    expect(first[0]).toEqual({
      class: 'rr-block',
      rr_width: expect.any(String),
      rr_height: expect.any(String),
    });
    expect(late).toEqual([
      expect.objectContaining({ rr_canvasStatus: 'limit' }),
    ]);
    expect(pictured(checkout)).toEqual(ids(0, 5));
    expect(limited(checkout)).toEqual([...ids(5, 8), 'late']);
    expect(reads).toEqual([...ids(0, 5), ...ids(0, 5)]);
  });

  it('applies maxCanvases without maxDimension', async () => {
    const { reads, snapshots } = await recordCanvases(
      { sampling: { canvas: 20 }, canvasOptions: { maxCanvases: 5 } },
      eight,
    );
    expect(pictured(snapshots[0])).toEqual(ids(0, 5));
    expect(limited(snapshots[0])).toEqual(ids(5, 8));
    expect(reads).toEqual(['empty', ...ids(0, 5)]);
  });

  it('gives the slot of a tainted canvas to the next canvas', async () => {
    const { port } = server.address() as AddressInfo;
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `const image = new Image();
       image.src = 'http://127.0.0.1:${port}/html/assets/robot.png';
       await image.decode();
       add('tainted').getContext('2d').drawImage(image, 0, 0);
       for (let i = 0; i < 3; i++) add('c' + i);`,
    );
    expect(snapshots[0].map((c) => c.rr_canvasStatus)).toEqual([
      'tainted',
      undefined,
      undefined,
      'limit',
    ]);
    expect(pictured(snapshots[0])).toEqual(ids(0, 2));
  });

  it('gives back the slot of a canvas it cannot read without maxDimension', async () => {
    const { port } = server.address() as AddressInfo;
    const { sampled, snapshots } = await recordCanvases(
      { sampling: { canvas: 20 }, canvasOptions: { maxCanvases: 5 } },
      `const image = new Image();
       image.src = 'http://127.0.0.1:${port}/html/assets/robot.png';
       await image.decode();
       add('tainted').getContext('2d').drawImage(image, 0, 0);
       for (let i = 0; i < 5; i++) add('c' + i);`,
      `const gl = document.createElement('canvas');
       gl.id = 'gl';
       gl.getContext('webgl');
       document.body.prepend(gl);
       await wait();
       window.rrweb.record.takeFullSnapshot();
       await wait();
       sampled.length = 0;
       await wait();`,
    );
    expect(pictured(snapshots[0])).toEqual(ids(0, 5));
    const checkout = snapshots[snapshots.length - 1];
    expect(pictured(checkout)).toEqual(ids(0, 4));
    expect(limited(checkout)).toEqual(['c4']);
    expect([...new Set(sampled)].sort()).toEqual([...ids(0, 4), 'gl']);
  });

  it('gives the slot of a webgl-blank canvas to the next canvas', async () => {
    const { snapshots } = await recordCanvases(
      {
        ...firstFrame,
        canvasOptions: { maxCanvases: 2, forcePreserveDrawingBuffer: false },
      },
      `for (let i = 0; i < 3; i++) add('c' + i);`,
      `const gl = document.createElement('canvas');
       gl.getContext('webgl', { preserveDrawingBuffer: false });
       document.body.prepend(gl);
       await wait();
       window.rrweb.record.takeFullSnapshot();`,
    );
    expect(
      snapshots[snapshots.length - 1].map((c) => c.rr_canvasStatus),
    ).toEqual(['webgl-blank', undefined, undefined, 'limit']);
  });

  it('keeps the slot of a deferred canvas', async () => {
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `for (let i = 0; i < 4; i++) add('c' + i);`,
      `let now = 0;
       performance.now = () => (now += 40);
       window.rrweb.record.takeFullSnapshot();`,
    );
    expect(snapshots[1].map((c) => c.rr_canvasStatus)).toEqual([
      undefined,
      'deferred',
      'limit',
      'limit',
    ]);
    expect(pictured(snapshots[1])).toEqual(['c0']);
  });

  it('takes no first pictures of canvases added after the full snapshot', async () => {
    const { reads, sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      '',
      `for (let i = 0; i < 10; i++) add('c' + i);
       await wait();
       await wait();`,
    );
    const adds = snapshots.slice(1).flat();
    expect(pictured(adds)).toEqual([]);
    expect(limited(adds).sort()).toEqual(ids(0, 10));
    expect(reads).toEqual([]);
    expect([...new Set(sampled)].sort()).toEqual(ids(0, 5));
  });

  it('samples the canvases pictured by the last full snapshot', async () => {
    const { sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      eight,
      `await wait();
       document.body.prepend(add('top'));
       await wait();
       window.rrweb.record.takeFullSnapshot();
       await wait();
       sampled.length = 0;
       await wait();`,
    );
    expect(pictured(snapshots[snapshots.length - 1])).toEqual([
      'top',
      ...ids(0, 4),
    ]);
    expect([...new Set(sampled)].sort()).toEqual([...ids(0, 4), 'top']);
  });

  it('takes no first pictures of same-origin iframe canvases', async () => {
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `const frame = document.createElement('iframe');
       frame.srcdoc = '<body></body>';
       document.body.appendChild(frame);
       await new Promise((r) => frame.addEventListener('load', r));
       add('f0', frame.contentDocument.body);
       for (let i = 0; i < 4; i++) add('c' + i);`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual(ids(0, 4));
    expect(limited(all)).toEqual(['f0']);
  });

  for (const options of [
    firstFrame,
    { ...firstFrame, canvasOptions: { maxCanvases: 0 } },
    { ...firstFrame, canvasOptions: { maxCanvases: 1.5 } },
    { ...firstFrame, sampling: {}, canvasOptions: { maxCanvases: 5 } },
    {},
  ]) {
    it(`keeps every first picture without a valid maxCanvases (${JSON.stringify(
      options,
    )})`, async () => {
      const { snapshots } = await recordCanvases(options, eight);
      expect(pictured(snapshots[0])).toEqual(ids(0, 8));
      expect(limited(snapshots[0])).toEqual([]);
    });
  }

  it('reads nothing with recordCanvas off', async () => {
    const { reads, snapshots } = await recordCanvases(
      { ...firstFrame, recordCanvas: false, canvasOptions: { maxCanvases: 5 } },
      eight,
    );
    expect(
      snapshots[0].filter((c) => c.rr_dataURL || c.rr_canvasStatus),
    ).toEqual([]);
    expect(reads).toEqual([]);
  });
});
