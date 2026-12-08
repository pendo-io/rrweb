import type * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import {
  CANVAS_STATUS_TAG,
  EventType,
  IncrementalSource,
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
          (window as any).spyFrame = (win: any) => {
            const read = win.HTMLCanvasElement.prototype.toDataURL;
            win.HTMLCanvasElement.prototype.toDataURL = function (...a: any) {
              if (this.isConnected) reads.push(this.id);
              return read.apply(this, a);
            };
            const draw = win.CanvasRenderingContext2D.prototype.drawImage;
            win.CanvasRenderingContext2D.prototype.drawImage = function (
              source: any,
              ...rest: any[]
            ) {
              if (source.id) reads.push(source.id);
              return draw.call(this, source, ...rest);
            };
          };
          const frame = (canvasIds: string[], parent: Node = document.body) => {
            const iframe = parent.ownerDocument!.createElement('iframe');
            iframe.srcdoc = `${canvasIds
              .map((id) => `<canvas id="${id}"></canvas>`)
              .join('')}<script>top.spyFrame(window);
              document.querySelectorAll('canvas').forEach((c) =>
                c.getContext('2d').fillRect(0, 0, 10, 10));</script>`;
            const loaded = new Promise((r) =>
              iframe.addEventListener('load', () => r(iframe)),
            );
            parent.appendChild(iframe);
            return loaded;
          };
          await new Function(
            'add',
            'wait',
            'frame',
            `return (async () => {${setup}})()`,
          )(add, wait, frame);
          performance.now = () => 0;
          const { record } = (window as any).rrweb;
          const start = () =>
            record({
              emit: (window as any).emit,
              recordCanvas: true,
              ...options,
            });
          let stop = start();
          (window as any).restart = () => {
            stop();
            stop = start();
          };
          await new Function(
            'add',
            'wait',
            'sampled',
            'frame',
            `return (async () => {${after}})()`,
          )(add, wait, sampled, frame);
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
  const loop = () => {
    const names = new Map<number, string>();
    const walk = (n: any) => {
      if (n.tagName === 'canvas') names.set(n.id, n.attributes.id);
      n.childNodes?.forEach(walk);
    };
    events.forEach((e: any) =>
      e.type === EventType.FullSnapshot
        ? walk(e.data.node)
        : e.data?.adds?.forEach((a: any) => walk(a.node)),
    );
    return events.flatMap((e: any) =>
      e.data?.source === IncrementalSource.CanvasMutation
        ? [{ id: names.get(e.data.id), cmd: e.data.commands[1].args }]
        : e.data?.tag === CANVAS_STATUS_TAG
        ? [{ id: names.get(e.data.payload.id), status: e.data.payload.reason }]
        : [],
    );
  };
  const framesOf = (id: string) =>
    loop().flatMap((f) => (f.id === id && f.cmd ? [f.cmd] : []));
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

  for (const options of [firstFrame, { sampling: { canvas: 20 } }]) {
    it(`gives same-origin iframe canvases the first-picture slots the top document leaves free (${JSON.stringify(
      options,
    )})`, async () => {
      const { reads, sampled, snapshots } = await recordCanvases(
        { ...options, canvasOptions: { maxCanvases: 20 } },
        `for (let i = 0; i < 7; i++) add('c' + i);
         await frame(['f0']);`,
      );
      const all = snapshots.flat();
      expect(pictured(all)).toEqual([...ids(0, 7), 'f0']);
      expect(limited(all)).toEqual([]);
      expect(reads).toContain('f0');
      expect([...new Set(sampled)].sort()).toEqual([...ids(0, 7), 'f0']);
    });
  }

  it('keeps maxCanvases across the top document and iframe documents', async () => {
    const { reads, sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `for (let i = 0; i < 3; i++) add('c' + i);
       await frame(['f0', 'f1', 'f2', 'f3']);`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual([...ids(0, 3), 'f0', 'f1']);
    expect(limited(all)).toEqual(['f2', 'f3']);
    expect(reads).toEqual([...ids(0, 3), 'f0', 'f1']);
    expect([...new Set(sampled)].sort()).toEqual([...ids(0, 3), 'f0', 'f1']);
  });

  for (const top of [5, 8]) {
    it(`gives iframe canvases no first picture when ${top} top canvases use every slot`, async () => {
      const { reads, snapshots } = await recordCanvases(
        { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
        `for (let i = 0; i < ${top}; i++) add('c' + i);
         await frame(['f0']);`,
      );
      const all = snapshots.flat();
      expect(pictured(all)).toEqual(ids(0, 5));
      expect(limited(all)).toEqual([...ids(5, top), 'f0']);
      expect(reads).toEqual(ids(0, 5));
    });
  }

  it('shares the free slots between iframes, nested iframes and iframes added later', async () => {
    const { reads, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `add('c0'); add('c1');
       const outer = await frame(['a0']);
       await frame(['n0'], outer.contentDocument.body);`,
      `await wait();
       await frame(['l0', 'l1']);`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual(['c0', 'c1', 'a0', 'n0', 'l0']);
    expect(limited(all)).toEqual(['l1']);
    expect(reads).toEqual(['c0', 'c1', 'a0', 'n0', 'l0']);
  });

  it('samples the canvases pictured by the last full snapshot across iframes and nested iframes', async () => {
    const { sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `add('c0'); add('c1');
       const outer = await frame(['a0']);
       await frame(['n0'], outer.contentDocument.body);
       await frame(['l0', 'l1']);`,
      `await wait();
       window.rrweb.record.takeFullSnapshot();
       await wait();
       sampled.length = 0;
       await wait();`,
    );
    const checkout = snapshots.slice(-4).flat();
    expect(pictured(checkout)).toEqual(['c0', 'c1', 'a0', 'l0', 'l1']);
    expect(limited(checkout)).toEqual(['n0']);
    expect([...new Set(sampled)].sort()).toEqual([
      'a0',
      'c0',
      'c1',
      'l0',
      'l1',
    ]);
  });

  it('spends the iframe slots on reloads and refills them at the next full snapshot', async () => {
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 3 } },
      `add('c0');
       await frame(['f0']);`,
      `const iframe = document.querySelector('iframe');
       for (let i = 0; i < 2; i++) {
         await wait();
         iframe.contentWindow.location.reload();
         await new Promise((r) => iframe.addEventListener('load', r, { once: true }));
       }
       await wait();
       window.rrweb.record.takeFullSnapshot();`,
    );
    const f0 = snapshots.flat().filter((c) => c.id === 'f0');
    expect(f0.map((c) => c.rr_canvasStatus ?? !!c.rr_dataURL)).toEqual([
      true,
      true,
      'limit',
      true,
    ]);
  });

  for (const restart of [
    'window.rrweb.record.takeFullSnapshot()',
    'window.restart()',
  ]) {
    it(`serializes a reloaded iframe once after ${restart}`, async () => {
      const { reads, snapshots } = await recordCanvases(
        { ...firstFrame, canvasOptions: { maxCanvases: 3 } },
        `add('c0');
         await frame(['f0']);`,
        `await wait();
         ${restart};
         await wait();
         const iframe = document.querySelector('iframe');
         iframe.contentWindow.location.reload();
         await new Promise((r) => iframe.addEventListener('load', r, { once: true }));`,
      );
      const f0 = snapshots.flat().filter((c) => c.id === 'f0');
      expect(f0.map((c) => c.rr_canvasStatus ?? !!c.rr_dataURL)).toEqual([
        true,
        true,
        true,
      ]);
      expect(reads.filter((id) => id === 'f0')).toHaveLength(3);
    });
  }

  it('keeps the slot of an iframe canvas over the time budget, as deferred, and samples it', async () => {
    const { sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `add('c0');
       await frame(['f0']);`,
      `await wait();
       let now = 0;
       performance.now = () => (now += 40);
       window.rrweb.record.takeFullSnapshot();
       await wait();
       performance.now = () => 1e6;
       await frame(['l0']);
       await wait();
       sampled.length = 0;`,
    );
    expect(
      snapshots
        .flat()
        .slice(-3)
        .map((c) => [c.id, c.rr_canvasStatus ?? !!c.rr_dataURL]),
    ).toEqual([
      ['c0', true],
      ['f0', 'deferred'],
      ['l0', 'limit'],
    ]);
    expect([...new Set(sampled)].sort()).toEqual(['c0', 'f0']);
  });

  it('keeps canvases added after the snapshot out of first pictures, in the top document and in a loaded iframe', async () => {
    const { reads, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `add('c0');
       await frame(['f0']);`,
      `await wait();
       add('late');
       add('inFrame', document.querySelector('iframe').contentDocument.body);
       await wait();`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual(['c0', 'f0']);
    expect(limited(all).sort()).toEqual(['inFrame', 'late']);
    expect(reads).toEqual(['c0', 'f0']);
  });

  it('gives the slot of a tainted iframe canvas to the next iframe canvas', async () => {
    const { port } = server.address() as AddressInfo;
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 3 } },
      `add('c0');
       const iframe = await frame(['f0', 'f1', 'f2']);
       const image = new Image();
       image.src = 'http://127.0.0.1:${port}/html/assets/robot.png';
       await image.decode();
       const tainted = add('tainted');
       tainted.getContext('2d').drawImage(image, 0, 0);
       iframe.contentDocument.body.prepend(tainted);`,
    );
    const all = snapshots.flat();
    expect(all.map((c) => c.rr_canvasStatus)).toEqual([
      undefined,
      'tainted',
      undefined,
      undefined,
      'limit',
    ]);
    expect(pictured(all)).toEqual(['c0', 'f0', 'f1']);
  });

  it('never reads blocked or masked iframe canvases and gives their slots on', async () => {
    const { reads, snapshots } = await recordCanvases(
      {
        ...firstFrame,
        canvasOptions: { maxCanvases: 3, maskSelector: '.mask' },
      },
      `add('c0');
       const masked = await frame(['m1']);
       masked.className = 'mask';
       const iframe = await frame(['b0', 'm0', 'f0', 'f1']);
       const doc = iframe.contentDocument;
       doc.getElementById('b0').className = 'rr-block';
       doc.getElementById('m0').className = 'mask';`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual(['c0', 'f0', 'f1']);
    expect(limited(all)).toEqual([]);
    expect(reads).toEqual(['c0', 'f0', 'f1']);
  });

  it('gives shadow canvases in an iframe document the iframe slots', async () => {
    const { reads, snapshots } = await recordCanvases(
      {
        ...firstFrame,
        canvasOptions: { maxCanvases: 3, maskSelector: '.mask' },
      },
      `add('masked').className = 'mask';
       add('c0');
       const doc = (await frame([])).contentDocument;
       const root = doc.body
         .appendChild(doc.createElement('div'))
         .attachShadow({ mode: 'open' });
       add('s0', root);
       add('s1', root);`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual(['c0', 's0', 's1']);
    expect(limited(all)).toEqual([]);
    expect(reads).toEqual(['c0', 's0', 's1']);
  });

  it('takes no slot for a canvas in an opaque sandboxed srcdoc iframe', async () => {
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `add('c0');
       const sandboxed = document.createElement('iframe');
       sandboxed.setAttribute('sandbox', '');
       sandboxed.srcdoc = '<canvas id="p0"></canvas>';
       document.body.appendChild(sandboxed);
       await frame(['f0']);`,
    );
    const all = snapshots.flat();
    expect(pictured(all)).toEqual(['c0', 'f0']);
    expect(limited(all)).toEqual(['p0']);
  });

  it('samples an iframe canvas whose first picture failed to encode', async () => {
    const { snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `add('c0');
       const iframe = await frame(['f0']);
       iframe.contentWindow.HTMLCanvasElement.prototype.toDataURL = () => {
         throw new Error('encode');
       };`,
      'await wait();',
    );
    expect(pictured(snapshots.flat())).toEqual(['c0']);
    expect(framesOf('f0').length).toBeGreaterThan(0);
  });

  it('records newer frames of a changing iframe canvas', async () => {
    await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `add('c0');
       await frame(['f0']);`,
      `const ctx = document
         .querySelector('iframe')
         .contentDocument.getElementById('f0')
         .getContext('2d');
       for (const color of ['red', 'lime', 'blue']) {
         await wait();
         ctx.fillStyle = color;
         ctx.fillRect(0, 0, 300, 150);
         await wait();
       }`,
    );
    const pictures = framesOf('f0').map((a) => a[0].args[0].data[0].base64);
    expect(new Set(pictures).size).toBeGreaterThanOrEqual(4);
  });

  const phases = (sampled: string[]) =>
    sampled
      .join()
      .split('|')
      .map((p) => [...new Set(p.split(',').filter(Boolean))].sort());

  it('applies maxCanvases to top and iframe canvases together in the frame loop', async () => {
    const { sampled } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 3 } },
      `add('c0');
       add('c1');
       await frame(['f0', 'f1']);`,
      `await wait();
       sampled.push('|');
       document.getElementById('c0').remove();
       await wait();
       sampled.push('|');
       await wait();`,
    );
    const [before, , after] = phases(sampled);
    expect([before, after]).toEqual([
      ['c0', 'c1', 'f0'],
      ['c1', 'f0', 'f1'],
    ]);
    expect(
      loop()
        .filter((e) => e.id === 'f1' && !e.cmd)
        .map((e) => e.status),
    ).toEqual(['limit', undefined]);
  });

  for (const maxFrameBytes of [undefined, 10]) {
    it(`applies maxDimension and maxFrameBytes (${maxFrameBytes}) to iframe frames`, async () => {
      await recordCanvases(
        { ...firstFrame, canvasOptions: { maxCanvases: 2, maxFrameBytes } },
        `const doc = (await frame(['f0'])).contentDocument;
         const f0 = Object.assign(doc.getElementById('f0'), {
           width: 1000,
           height: 500,
         });
         f0.getContext('2d').fillRect(0, 0, 1000, 500);`,
        'await wait();',
      );
      const frames = framesOf('f0');
      const statuses = loop().filter((e) => e.id === 'f0' && !e.cmd);
      if (maxFrameBytes) {
        expect(frames).toEqual([]);
        expect(statuses).toEqual([{ id: 'f0', status: 'encode-error' }]);
        return;
      }
      expect(statuses).toEqual([]);
      expect(frames[0].slice(1)).toEqual([0, 0, 1000, 500]);
      const { data, type } = frames[0][0].args[0];
      expect(
        await page.evaluate(
          async (base64, type) => {
            const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([bytes], { type }));
            return [image.width, image.height];
          },
          data[0].base64,
          type,
        ),
      ).toEqual([480, 240]);
    });
  }

  it('never samples blocked, masked, cross-origin or opaque sandboxed iframe canvases', async () => {
    const { port } = server.address() as AddressInfo;
    const { reads, sampled } = await recordCanvases(
      {
        ...firstFrame,
        canvasOptions: { maxCanvases: 20, maskSelector: '.mask' },
      },
      `add('c0');
       (await frame(['m1'])).className = 'mask';
       (await frame(['k0'])).id = 'later';
       const doc = (await frame(['b0', 'm0', 'f0'])).contentDocument;
       doc.getElementById('b0').className = 'rr-block';
       doc.getElementById('m0').className = 'mask';
       const sandboxed = document.createElement('iframe');
       sandboxed.setAttribute('sandbox', '');
       sandboxed.srcdoc = '<canvas id="p0"></canvas>';
       document.body.appendChild(sandboxed);
       const cross = document.createElement('iframe');
       cross.src = 'http://127.0.0.1:${port}/html/canvas.html';
       await new Promise((r) => {
         cross.onload = r;
         document.body.appendChild(cross);
       });`,
      `document.getElementById('later').className = 'rr-block';
       await wait();`,
    );
    expect([...new Set(sampled)].sort()).toEqual(['c0', 'f0']);
    expect(reads).toEqual(['c0', 'k0', 'f0']);
    expect(framesOf('f0').length).toBeGreaterThan(0);
  });

  it('samples nested iframe canvases, not ones under a later blocked ancestor or slotted into blocked shadow content', async () => {
    const { sampled } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 20 } },
      `const outer = await frame([]);
       await frame(['n0'], outer.contentDocument.body);
       const wrap = document.body.appendChild(document.createElement('div'));
       wrap.id = 'wrap';
       await frame(['w0'], wrap);
       const host = document.body.appendChild(document.createElement('div'));
       host.attachShadow({ mode: 'open' }).innerHTML =
         '<div class="rr-block"><slot></slot></div>';
       await frame(['s0'], host);`,
      `document.getElementById('wrap').className = 'rr-block';
       await wait();`,
    );
    expect([...new Set(sampled)].sort()).toEqual(['n0']);
  });

  it('stops sampling the canvases of a removed or navigated iframe and frees their slots', async () => {
    const { sampled } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 2 } },
      `add('c0');
       await frame(['a0']);
       await frame(['b0']);`,
      `await wait();
       sampled.push('|');
       const [a, b] = document.querySelectorAll('iframe');
       a.remove();
       await wait();
       sampled.push('|');
       await wait();
       sampled.push('|');
       await new Promise((r) => {
         b.onload = r;
         b.srcdoc = '<canvas id="n0"></canvas>';
       });
       await wait();
       sampled.push('|');
       await wait();`,
    );
    const [before, , removed, , navigated] = phases(sampled);
    expect([before, removed, navigated]).toEqual([
      ['a0', 'c0'],
      ['b0', 'c0'],
      ['c0', 'n0'],
    ]);
  });

  it('samples only top canvases on a page without same-origin iframe canvases (unchanged)', async () => {
    const { port } = server.address() as AddressInfo;
    const { sampled } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `for (let i = 0; i < 3; i++) add('c' + i);
       await frame([]);
       const cross = document.createElement('iframe');
       cross.src = 'http://127.0.0.1:${port}/html/canvas.html';
       await new Promise((r) => {
         cross.onload = r;
         document.body.appendChild(cross);
       });`,
      'await wait();',
    );
    expect([...new Set(sampled)].sort()).toEqual(ids(0, 3));
    expect(loop().filter((e) => !e.cmd)).toEqual([]);
  });

  for (const options of [
    firstFrame,
    { ...firstFrame, canvasOptions: { maxCanvases: 0 } },
    { ...firstFrame, sampling: {}, canvasOptions: { maxCanvases: 5 } },
  ]) {
    it(`keeps every iframe first picture without a valid maxCanvases (${JSON.stringify(
      options,
    )})`, async () => {
      const { snapshots } = await recordCanvases(
        options,
        `for (let i = 0; i < 8; i++) add('c' + i);
         await frame(['f0', 'f1']);`,
      );
      const all = snapshots.flat();
      expect(pictured(all)).toEqual([...ids(0, 8), 'f0', 'f1']);
      expect(limited(all)).toEqual([]);
    });
  }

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

  const shadowCanvases = (
    options: object,
    guard?: 'appendChild' | 'parseFromString',
  ) =>
    page.evaluate(
      async (options, guard) => {
        const reads: string[] = [];
        const spy = (win: any) => {
          const proto = win.CanvasRenderingContext2D.prototype;
          const { drawImage } = proto;
          proto.drawImage = function (this: any, source: any, ...rest: any[]) {
            if (source.isConnected && source.id) reads.push(source.id);
            return drawImage.call(this, source, ...rest);
          };
        };
        spy(window);
        window.createImageBitmap = (source: any) => {
          reads.push(`frame:${source.id}`);
          return new Promise(() => undefined);
        };
        let hosts = 0;
        let parses = 0;
        customElements.define(
          'x-host',
          class extends HTMLElement {
            constructor() {
              super();
              hosts--;
            }
          },
        );
        const el = (parent: Node, tag: string, className = '') => {
          if (tag === 'x-host' && parent.ownerDocument === document) hosts++;
          const node = parent.ownerDocument!.createElement(tag);
          node.className = className;
          return parent.appendChild(node);
        };
        const shadow = (parent: Node, className = '', mode = 'open') =>
          el(parent, 'x-host', className).attachShadow({
            mode: mode as ShadowRootMode,
          });
        const add = (parent: Node, id: string) => {
          const canvas = el(parent, 'canvas', id) as HTMLCanvasElement;
          canvas.id = id;
          canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
          return canvas;
        };
        const body = document.body;
        const masked = shadow(el(body, 'div', 'mask'));
        add(masked, 'inMaskedParent');
        el(masked, 'p').textContent = 'secret text';
        add(shadow(body, 'mask'), 'inMaskedHost');
        add(shadow(shadow(el(body, 'div', 'mask'))), 'nested');
        add(shadow(el(shadow(body), 'div', 'mask')), 'maskInShadow');
        add(shadow(el(body, 'div', 'mask'), '', 'closed'), 'closed');
        add(shadow(body), 'plainShadow');
        add(body, 'plain');
        add(
          el(shadow(el(body, 'div', 'outer')), 'div', 'inner'),
          'crossBoundary',
        );
        const list = el(body, 'div', 'list');
        el(list, 'div');
        add(shadow(list), 'nthChildLimit');
        add(shadow(el(body, 'div', 'MASK')), 'quirks');
        const later = shadow(body);
        const laterIgnored = shadow(body);
        const frame = el(body, 'iframe') as HTMLIFrameElement;
        frame.srcdoc = '<body></body>';
        await new Promise((r) => frame.addEventListener('load', r));
        spy(frame.contentWindow);
        add(shadow(el(frame.contentDocument!.body, 'div', 'mask')), 'inFrame');
        add(shadow(frame.contentDocument!.body), 'plainInFrame');
        add(
          shadow(el(frame.contentDocument!.body, 'div', 'MASK')),
          'upperInFrame',
        );
        if (guard === 'parseFromString') {
          DOMParser.prototype.parseFromString = () => {
            parses++;
            throw new TypeError('TrustedHTML');
          };
        }
        if (guard === 'appendChild') {
          const { appendChild } = Node.prototype;
          Node.prototype.appendChild = function <T extends Node>(
            this: Node,
            node: T,
          ): T {
            if (!this.ownerDocument?.defaultView) throw new Error('guard');
            return appendChild.call(this, node) as T;
          };
        }
        performance.now = () => 0;
        const { record } = (window as any).rrweb;
        record({
          emit: (window as any).emit,
          recordCanvas: true,
          sampling: { canvas: 2 },
          dataURLOptions: {
            type: 'image/webp',
            quality: 0.4,
            maxDimension: 480,
          },
          ...options,
        });
        await new Promise((r) => setTimeout(r, 100));
        (later.host as HTMLElement).className = 'rr-block';
        add(later, 'addedInBlocked');
        (laterIgnored.host as HTMLElement).className = 'ignore';
        add(laterIgnored, 'addedInIgnored');
        add(shadow(body, 'mask'), 'addedInMasked');
        await new Promise((r) => setTimeout(r, 1000));
        return { reads, hosts, parses };
      },
      options,
      guard,
    );

  const canvasesById = () =>
    Object.fromEntries(
      events
        .flatMap((e: any) =>
          e.type === EventType.FullSnapshot
            ? canvasAttributes(e.data.node)
            : (e.data?.adds ?? []).flatMap((a: any) =>
                canvasAttributes(a.node),
              ),
        )
        .map((c: any) => [c.class, c]),
    );

  const mask = '.mask,.outer .inner,.list > :nth-child(2)';

  it('never reads a canvas inside the shadow root of a blocked or masked host', async () => {
    const { reads, hosts } = await shadowCanvases({
      blockSelector: `.ignore,canvas:is(${mask}),:is(${mask}) canvas`,
      maskTextSelector: '.mask',
    });
    const canvases = canvasesById();
    for (const id of [
      'inMaskedParent',
      'inMaskedHost',
      'nested',
      'maskInShadow',
      'addedInBlocked',
      'addedInIgnored',
      'addedInMasked',
      'inFrame',
      'crossBoundary',
      'quirks',
    ]) {
      expect(canvases[id]).toEqual({
        class: id,
        rr_width: expect.any(String),
        rr_height: expect.any(String),
      });
    }
    expect(canvases.closed).toBeUndefined();
    for (const id of [
      'plain',
      'plainShadow',
      'plainInFrame',
      'upperInFrame',
      'nthChildLimit',
    ]) {
      expect(canvases[id].rr_dataURL).toEqual(expect.any(String));
    }
    expect(reads.filter((id) => !id.startsWith('frame:')).sort()).toEqual([
      'nthChildLimit',
      'plain',
      'plainInFrame',
      'plainShadow',
      'upperInFrame',
    ]);
    expect(reads.filter((id) => id.startsWith('frame:'))).toEqual([
      'frame:plain',
    ]);
    expect(hosts).toBe(0);
    const json = JSON.stringify(events);
    expect(json).not.toContain('secret text');
    expect(json).toContain('****** ****');
  });

  it('keeps shadow canvases without a block selector, still blocking by block class', async () => {
    const { reads } = await shadowCanvases({});
    const canvases = canvasesById();
    for (const id of ['inMaskedParent', 'inMaskedHost', 'nested', 'plain']) {
      expect(canvases[id].rr_dataURL).toEqual(expect.any(String));
    }
    expect(canvases.addedInBlocked).toEqual(
      expect.objectContaining({ rr_width: expect.any(String) }),
    );
    expect(reads).toContain('inMaskedHost');
  });

  it('blocks shadow canvases when the selector check throws', async () => {
    const { reads } = await shadowCanvases(
      { blockSelector: `canvas:is(${mask}),:is(${mask}) canvas` },
      'appendChild',
    );
    const canvases = canvasesById();
    for (const id of ['inMaskedParent', 'plainShadow']) {
      expect(canvases[id].rr_dataURL).toBeUndefined();
    }
    expect(canvases.plain.rr_dataURL).toEqual(expect.any(String));
    expect(reads).not.toContain('inMaskedParent');
  });

  it('checks standards-mode shadow canvases without DOMParser', async () => {
    const { reads, parses } = await shadowCanvases(
      { blockSelector: `canvas:is(${mask}),:is(${mask}) canvas` },
      'parseFromString',
    );
    expect(parses).toBe(1);
    const canvases = canvasesById();
    expect(canvases.inFrame.rr_dataURL).toBeUndefined();
    expect(canvases.quirks.rr_dataURL).toBeUndefined();
    expect(canvases.plainInFrame.rr_dataURL).toEqual(expect.any(String));
    expect(reads).toContain('plainInFrame');
  });

  const shadowAndLight = `
    const shadow = (parent = document.body, className = '') => {
      const host = parent.appendChild(document.createElement('div'));
      host.className = className;
      return host.attachShadow({ mode: 'open' });
    };
    const root = shadow();
    for (let i = 0; i < 2; i++) add('s' + i, root);
    add('s2', root.appendChild(document.createElement('div')));
    Object.assign(add('emptyShadow', root), { width: 0 });
    add('nested', shadow(shadow()));
    add('masked', shadow(shadow(), 'mask'));
    for (let i = 0; i < 8; i++) add('c' + i);
    add('after', shadow());`;
  const shadowIds = ['s0', 's1', 's2', 'nested', 'after'];

  for (const options of [firstFrame, { sampling: { canvas: 20 } }]) {
    it(`gives no first-picture slots to shadow canvases when light canvases fill maxCanvases (${JSON.stringify(
      options,
    )})`, async () => {
      const { reads, sampled, snapshots } = await recordCanvases(
        {
          blockSelector: '.mask canvas',
          ...options,
          canvasOptions: { maxCanvases: 5 },
        },
        shadowAndLight,
        `await wait();
         window.rrweb.record.takeFullSnapshot();
         await wait();
         add('lateShadow', document.querySelector('div').shadowRoot);
         await wait();
         await wait();`,
      );
      const [first, checkout, late] = snapshots;
      for (const snapshot of [first, checkout]) {
        expect(pictured(snapshot)).toEqual(ids(0, 5));
        expect(limited(snapshot)).toEqual([
          's0',
          's1',
          's2',
          'nested',
          ...ids(5, 8),
          'after',
        ]);
        expect(snapshot.find((c) => c.id === 'emptyShadow')).toEqual({
          id: 'emptyShadow',
          width: '0',
        });
      }
      expect(limited(late)).toEqual(['lateShadow']);
      expect([...new Set([...reads, ...sampled])].sort()).toEqual(
        options === firstFrame ? ids(0, 5) : [...ids(0, 5), 'emptyShadow'],
      );
    });
  }

  const shadowFirst = (shadows: number, lights: number) => `
    const root = document.body
      .appendChild(document.createElement('div'))
      .attachShadow({ mode: 'open' });
    for (let i = 0; i < ${shadows}; i++)
      add('s' + i, root.appendChild(document.createElement('div')));
    for (let i = 0; i < ${lights}; i++) add('c' + i);`;

  it('pictures a lone shadow canvas with maxCanvases', async () => {
    const { reads, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      shadowFirst(1, 0),
      'await wait();',
    );
    expect(pictured(snapshots[0])).toEqual(['s0']);
    expect(limited(snapshots[0])).toEqual([]);
    expect(reads).toContain('s0');
  });

  it('does not count blocked light canvases against shadow first pictures', async () => {
    const { reads, sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `${shadowFirst(1, 0)}
       for (let i = 0; i < 3; i++) add('b' + i).className = 'rr-block';
       const blocked = document.body.appendChild(document.createElement('div'));
       blocked.className = 'rr-block';
       for (let i = 3; i < 5; i++) add('b' + i, blocked);`,
      'await wait();',
    );
    expect(pictured(snapshots[0])).toEqual(['s0']);
    expect(limited(snapshots[0])).toEqual([]);
    expect([...new Set([...reads, ...sampled])]).toEqual(['s0']);
  });

  it('gives shadow canvases the first-picture slots light canvases leave free', async () => {
    const { reads, sampled, snapshots } = await recordCanvases(
      { ...firstFrame, canvasOptions: { maxCanvases: 5 } },
      `${shadowFirst(3, 3)}
       Object.assign(add('empty'), { width: 0 });`,
      `await wait();
       window.rrweb.record.takeFullSnapshot();
       await wait();`,
    );
    for (const snapshot of snapshots) {
      expect(pictured(snapshot)).toEqual(['s0', 's1', ...ids(0, 3)]);
      expect(limited(snapshot)).toEqual(['s2']);
    }
    expect([...new Set([...reads, ...sampled])].sort()).toEqual([
      ...ids(0, 3),
      's0',
      's1',
    ]);
  });

  it('keeps first pictures of shadow canvases without maxCanvases', async () => {
    const { reads, sampled, snapshots } = await recordCanvases(
      { ...firstFrame, blockSelector: '.mask canvas' },
      shadowAndLight,
      'await wait();',
    );
    expect(pictured(snapshots[0])).toEqual([
      's0',
      's1',
      's2',
      'nested',
      ...ids(0, 8),
      'after',
    ]);
    expect(limited(snapshots[0])).toEqual([]);
    expect(reads).not.toContain('masked');
    expect(sampled.filter((id) => shadowIds.includes(id))).toEqual([]);
  });

  const slottedCanvases = (options: object) =>
    page.evaluate(async (options) => {
      const reads: string[] = [];
      const proto = CanvasRenderingContext2D.prototype as any;
      const { drawImage } = proto;
      proto.drawImage = function (this: any, source: any, ...rest: any[]) {
        if (source.isConnected && source.id) reads.push(source.id);
        return drawImage.call(this, source, ...rest);
      };
      const bitmap = window.createImageBitmap;
      window.createImageBitmap = ((source: any) => {
        reads.push(`frame:${source.id}`);
        return bitmap(source);
      }) as typeof createImageBitmap;
      Object.defineProperty(Element.prototype, 'assignedSlot', {
        get: () => null,
      });
      const body = document.body;
      const host = (parent: Node, html: string, mode = 'open') => {
        const el = parent.appendChild(document.createElement('div'));
        el.attachShadow({ mode: mode as ShadowRootMode }).innerHTML = html;
        return el;
      };
      const add = (parent: Node, id: string, slot = '') => {
        const canvas = document.createElement('canvas');
        Object.assign(canvas, { id, className: id, slot });
        canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
        return parent.appendChild(canvas);
      };
      const masked = '<div class="mask"><slot></slot></div>';
      add(body, 'plain');
      add(host(body, '<slot></slot>'), 'slottedPlain');
      add(host(body, masked), 'defaultSlot');
      add(
        host(body, masked).appendChild(document.createElement('div')),
        'slottedWrapper',
      );
      const manual = body.appendChild(document.createElement('div'));
      manual.attachShadow({
        mode: 'open',
        slotAssignment: 'manual',
      } as ShadowRootInit).innerHTML = masked;
      manual.shadowRoot!.querySelector('slot')!.assign(add(manual, 'assigned'));
      const unmasked = host(body, masked);
      add(unmasked, 'unmasked');
      const named = host(
        body,
        '<div class="mask"><slot name="a"></slot></div><slot></slot>',
      );
      add(named, 'namedSlot', 'a');
      add(named, 'defaultBesideNamed');
      add(host(body, '<slot class="mask"></slot>'), 'maskedSlot');
      add(
        host(body, '<div class="rr-block"><slot></slot></div>'),
        'blockClass',
      );
      const outer = host(body, '<div><slot></slot></div>');
      const inner = outer.shadowRoot!.firstElementChild!;
      inner.attachShadow({ mode: 'open' }).innerHTML =
        '<p class="mask"><slot></slot></p>';
      add(outer, 'nestedSlot');
      const inShadow = host(body, '').shadowRoot!.appendChild(
        document.createElement('div'),
      );
      inShadow.attachShadow({ mode: 'open' }).innerHTML = masked;
      add(inShadow, 'inShadow');
      add(host(body, masked, 'closed'), 'closedSlot');
      const moving = host(
        body,
        '<slot name="open"></slot><div class="mask"><slot name="hidden"></slot></div>',
      );
      const reassigned = add(moving, 'reassigned', 'open');
      const released = add(moving, 'released', 'hidden');
      performance.now = () => 0;
      const { record } = (window as any).rrweb;
      record({
        emit: (window as any).emit,
        recordCanvas: true,
        sampling: { canvas: 4 },
        dataURLOptions: { type: 'image/webp', quality: 0.4, maxDimension: 480 },
        ...options,
      });
      await new Promise((r) => setTimeout(r, 800));
      add(host(body, masked), 'addedSlotted');
      reassigned.slot = 'hidden';
      released.slot = 'open';
      unmasked.shadowRoot!.firstElementChild!.className = '';
      reads.push('moved');
      await new Promise((r) => setTimeout(r, 800));
      return reads;
    }, options);

  const slottedPictured = [
    'plain',
    'slottedPlain',
    'defaultBesideNamed',
    'closedSlot',
    'reassigned',
  ];

  it('never reads a canvas slotted into masked or blocked shadow content', async () => {
    const reads = await slottedCanvases({
      blockSelector: '.ignore,canvas:is(.mask),:is(.mask) canvas',
      canvasOptions: { maxCanvases: 20 },
    });
    const canvases = canvasesById();
    for (const id of [
      'defaultSlot',
      'slottedWrapper',
      'assigned',
      'unmasked',
      'released',
      'namedSlot',
      'maskedSlot',
      'blockClass',
      'nestedSlot',
      'inShadow',
      'addedSlotted',
    ]) {
      expect(canvases[id]).toEqual({
        class: id,
        rr_width: expect.any(String),
        rr_height: expect.any(String),
      });
    }
    for (const id of slottedPictured)
      expect(canvases[id].rr_dataURL).toEqual(expect.any(String));
    const firstReads = reads.filter((id) => !id.startsWith('frame:'));
    expect(firstReads.slice(0, -1).sort()).toEqual([...slottedPictured].sort());
    const frames = (from: number, to = reads.length) =>
      new Set(reads.slice(from, to).filter((id) => id.startsWith('frame:')));
    const moved = reads.indexOf('moved');
    expect(frames(0, moved)).toEqual(
      new Set(slottedPictured.map((id) => `frame:${id}`)),
    );
    expect(frames(moved)).toEqual(
      new Set(
        [
          ...slottedPictured.filter((id) => id !== 'reassigned'),
          'released',
          'unmasked',
        ].map((id) => `frame:${id}`),
      ),
    );
  });

  it('keeps slotted canvases without a block selector, still blocking by block class', async () => {
    const reads = await slottedCanvases({});
    const canvases = canvasesById();
    for (const id of ['defaultSlot', 'namedSlot', 'nestedSlot', 'inShadow'])
      expect(canvases[id].rr_dataURL).toEqual(expect.any(String));
    expect(canvases.blockClass.rr_dataURL).toBeUndefined();
    expect(reads).not.toContain('frame:blockClass');
    expect(reads).toContain('frame:plain');
  });

  const patchedAfterRecord = (patch: string, options: object) =>
    page.evaluate(
      async (patch, options) => {
        const reads: string[] = [];
        const proto = CanvasRenderingContext2D.prototype as any;
        const { drawImage } = proto;
        proto.drawImage = function (this: any, source: any, ...rest: any[]) {
          if (source.isConnected && source.id) reads.push(source.id);
          return drawImage.call(this, source, ...rest);
        };
        const bitmap = window.createImageBitmap;
        window.createImageBitmap = ((source: any) => {
          reads.push(`frame:${source.id}`);
          return bitmap(source);
        }) as typeof createImageBitmap;
        const wait = () => new Promise((r) => setTimeout(r, 400));
        performance.now = () => 0;
        const E = Element.prototype as any;
        const get = Object.getOwnPropertyDescriptor(E, 'assignedSlot')!.get!;
        const native = 'function get assignedSlot() { [native code] }';
        const looksNative = (fn: () => null) =>
          Object.assign(fn, { toString: () => native });
        const blockIframe = (how: string) =>
          Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
            get() {
              if (how === 'throw') throw new Error('blocked');
              return null;
            },
          });
        const spoofs: Record<string, () => unknown> = {
          bound: () => (() => null).bind(null),
          proxy: () => new Proxy(get, { apply: () => null }),
          comment: () => new Function('return null // [native code]'),
          toString: () => looksNative(() => null),
          other: () => Object.getOwnPropertyDescriptor(E, 'shadowRoot')!.get,
          zone: () => {
            const proto = Object.create(E, Object.getOwnPropertyDescriptors(E));
            Object.defineProperty(proto, 'assignedSlot', {
              get: looksNative(() => null),
            });
            Object.assign(window, {
              Zone: { __symbol__: (k: string) => `__zone_symbol__${k}` },
              __zone_symbol__Element: { prototype: proto },
            });
            return get;
          },
          nobody: () => {
            Object.defineProperty(E, 'shadowRoot', { get: () => null });
            document.body.remove();
            return () => null;
          },
          lateToString: () => {
            const fake = () => null;
            const { toString } = Function.prototype;
            Function.prototype.toString = function (this: unknown) {
              return this === fake ? native : toString.call(this);
            };
            return fake;
          },
          call: () => {
            const fake = () => null;
            const { call } = Function.prototype;
            Function.prototype.call = function (this: any, self, ...a) {
              return self === fake ? native : call.apply(this, [self, ...a]);
            };
            return fake;
          },
          anchorHost: () => {
            const anchor = HTMLAnchorElement.prototype;
            Object.defineProperty(ShadowRoot.prototype, 'host', {
              get: Object.getOwnPropertyDescriptor(anchor, 'host')!.get,
            });
            return get;
          },
          firefox: () => {
            delete (ShadowRoot.prototype as any).getSelection;
            return blockIframe('null') && get;
          },
          throw: () => blockIframe('throw') && (() => null),
          null: () => blockIframe('null') && (() => null),
          csp: () => () => null,
          create: () => {
            const { createElement } = document;
            document.createElement = function (this: Document, tag: string) {
              if (tag === 'iframe') throw new Error('blocked');
              return createElement.call(this, tag);
            } as typeof createElement;
            return () => null;
          },
          node: () => {
            const { contains } = Node.prototype;
            Node.prototype.contains = function (this: Node, other) {
              return contains.call(this, other);
            };
            return blockIframe('null') && get;
          },
          shadow: () => {
            const S = ShadowRoot.prototype;
            const { get: host } = Object.getOwnPropertyDescriptor(S, 'host')!;
            Object.defineProperty(S, 'host', { get: host!.bind(document) });
            return blockIframe('null') && get;
          },
        };
        const [name, how] = patch.split(':');
        const body = document.body;
        if (name === 'spoof')
          Object.defineProperty(E, 'assignedSlot', { get: spoofs[how]() });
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
          ...options,
        });
        document.documentElement.appendChild(body);
        await wait();
        const target: any =
          name in Element.prototype ? Element.prototype : ShadowRoot.prototype;
        if (how === 'delete') delete target[name];
        else if (how && name !== 'spoof')
          Object.defineProperty(target, name, { get: () => null });
        const host = (parent: Node, html: string) => {
          const el = parent.appendChild(document.createElement('div'));
          el.attachShadow({ mode: 'open' }).innerHTML = html;
          return el;
        };
        const add = (parent: Node, id: string) => {
          const canvas = document.createElement('canvas');
          Object.assign(canvas, { id, className: id });
          canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
          return parent.appendChild(canvas);
        };
        add(body, 'plain');
        add(host(body, '<slot></slot>'), 'slottedPlain');
        add(host(body, '<div class="mask"><slot></slot></div>'), 'maskedSlot');
        add(host(body, '<p class="rr-block"><slot></slot></p>'), 'blockedSlot');
        const masked = body.appendChild(document.createElement('div'));
        masked.className = 'mask';
        add(host(masked, '<slot></slot>'), 'hostInMask');
        await wait();
        record.takeFullSnapshot();
        await wait();
        return reads;
      },
      patch,
      options,
    );

  const leakPaths = {
    blockSelector: {
      blockSelector: '.ignore,canvas:is(.mask),:is(.mask) canvas',
    },
    maskSelector: { canvasOptions: { maskSelector: '.mask' } },
  };
  for (const [path, options] of Object.entries(leakPaths)) {
    for (const patch of [
      '',
      'assignedSlot:null',
      'assignedSlot:delete',
      'shadowRoot:null',
      'shadowRoot:delete',
      'host:delete',
      'mode:delete',
      ...[
        'bound',
        'proxy',
        'comment',
        'toString',
        'other',
        'zone',
        'nobody',
        'lateToString',
        'call',
        'anchorHost',
        'firefox',
      ].map((spoof) => `spoof:${spoof}`),
    ]) {
      it(`never reads a canvas slotted into masked or blocked content on a patched page (${path}, ${
        patch || 'unpatched'
      })`, async () => {
        const reads = await patchedAfterRecord(patch, options);
        const pictured = events
          .flatMap((e) =>
            e.type === EventType.FullSnapshot
              ? canvasAttributes(e.data.node)
              : [],
          )
          .filter((c: any) => c.rr_dataURL)
          .map((c: any) => c.class);
        const read = [...new Set(reads.map((r) => r.replace('frame:', '')))];
        expect(pictured).toEqual(['plain', 'slottedPlain']);
        expect(read.sort()).toEqual(['plain', 'slottedPlain']);
        expect(reads).toContain('frame:slottedPlain');
      });
    }
  }

  const failPaths = {
    ...leakPaths,
    command: { canvasOptions: { maskSelector: '.mask' }, sampling: {} },
  };
  for (const [walk, options] of Object.entries(failPaths)) {
    for (const how of ['throw', 'null', 'csp', 'create', 'node', 'shadow']) {
      it(`fails closed and leaves no iframe when the clean iframe lookup fails (${walk}, ${how})`, async () => {
        if (how === 'csp') {
          await page.setRequestInterception(true);
          page.on('request', (r) =>
            r.respond({
              contentType: 'text/html',
              headers: { 'Content-Security-Policy': 'sandbox allow-scripts' },
              body: '<html><body></body></html>',
            }),
          );
          await page.reload();
          await page.addScriptTag({
            path: path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
          });
        }
        const warnings: string[] = [];
        page.on('console', (m) => {
          if (m.text().includes('could not be verified'))
            warnings.push(m.text());
        });
        const reads = await patchedAfterRecord(`spoof:${how}`, options);
        const canvases = events
          .filter((e) => e.type === EventType.FullSnapshot)
          .flatMap((e: any) => canvasAttributes(e.data.node));
        expect(reads).toEqual([]);
        expect(canvases.map((c: any) => c.class)).toContain('maskedSlot');
        expect(canvases.filter((c: any) => c.rr_dataURL)).toEqual([]);
        expect(
          events.filter(
            (e) =>
              e.type === EventType.IncrementalSnapshot &&
              e.data.source === IncrementalSource.CanvasMutation,
          ),
        ).toEqual([]);
        expect(warnings).toHaveLength(1);
        expect(
          await page.evaluate(() => document.querySelectorAll('iframe').length),
        ).toBe(0);
      });
    }
  }

  it('never calls a DOM method patched after record()', async () => {
    const calls = await page.evaluate(async () => {
      const calls: string[] = [];
      const wait = () => new Promise((r) => setTimeout(r, 400));
      (window as any).rrweb.record({
        emit: (window as any).emit,
        recordCanvas: true,
        sampling: { canvas: 4 },
        canvasOptions: { maxCanvases: 5 },
      });
      await wait();
      for (const name of ['contains', 'getRootNode'] as const) {
        const original = Node.prototype[name] as (...a: unknown[]) => unknown;
        (Node.prototype as any)[name] = function (this: Node, ...a: unknown[]) {
          calls.push(name);
          return original.apply(this, a);
        };
      }
      const el = document.body.appendChild(document.createElement('div'));
      el.attachShadow({ mode: 'open' }).innerHTML =
        '<canvas width="10" height="10"></canvas>';
      el.remove();
      document.body.appendChild(el);
      await wait();
      (window as any).rrweb.record.takeFullSnapshot();
      await wait();
      return calls;
    });
    expect(calls).toEqual([]);
    expect(events.some((e) => e.type === EventType.FullSnapshot)).toBe(true);
  });

  for (const when of ['before', 'after', 'fake']) {
    it(`keeps rrweb listeners out of a zone.js patched addEventListener (${when})`, async () => {
      const zone = () =>
        page.evaluate((fake) => {
          const sym = (k: string) => `__zone_symbol__${k}`;
          const proto = EventTarget.prototype as any;
          const original = proto.addEventListener;
          const patched = function (this: EventTarget, ...args: unknown[]) {
            (window as any).zoneCalls++;
            return original.apply(this, args);
          };
          (window as any).zoneCalls = 0;
          (window as any).Zone = { __symbol__: sym };
          if (fake) return void (proto[sym('addEventListener')] = patched);
          Object.assign(patched, { [sym('OriginalDelegate')]: original });
          proto[sym('addEventListener')] = original;
          proto.addEventListener = patched;
          const { toString } = Function.prototype;
          Function.prototype.toString = function (this: any) {
            return toString.call(this?.[sym('OriginalDelegate')] || this);
          };
        }, when === 'fake');
      const start = () =>
        page.evaluate(() => {
          const w = window as any;
          w.stop?.();
          w.stop = w.rrweb.record({ emit: w.emit });
        });
      if (when !== 'after') {
        await zone();
        await page.addScriptTag({
          path: path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
        });
      } else await start();
      if (when === 'after') await zone();
      await start();
      await start();
      expect(await page.evaluate(() => (window as any).zoneCalls)).toBe(0);
      expect(
        events.filter((e) => e.type === EventType.FullSnapshot).length,
      ).toBeGreaterThan(1);
    });
  }

  it('creates the same hidden iframes on a patched page and leaves none', async () => {
    const count = (patch: boolean) =>
      page.evaluate((patch) => {
        if (patch)
          Object.defineProperty(Element.prototype, 'assignedSlot', {
            get: () => null,
          });
        let added = 0;
        new MutationObserver((records) =>
          records.forEach((r) =>
            r.addedNodes.forEach((n) => (added += +(n.nodeName === 'IFRAME'))),
          ),
        ).observe(document, { childList: true, subtree: true });
        const canvas = document.createElement('canvas');
        const el = document.body.appendChild(document.createElement('div'));
        el.attachShadow({ mode: 'open' }).innerHTML = '<slot></slot>';
        el.appendChild(canvas).getContext('2d')!.fillRect(0, 0, 10, 10);
        (window as any).rrweb.record({
          emit: (window as any).emit,
          recordCanvas: true,
          sampling: { canvas: 4 },
        });
        return new Promise<number[]>((r) =>
          setTimeout(
            () => r([added, document.querySelectorAll('iframe').length]),
            400,
          ),
        );
      }, patch);
    expect(await count(false)).toEqual([0, 0]);
    await page.reload();
    await page.addScriptTag({
      path: path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
    });
    const [created, left] = await count(true);
    expect(created).toBeGreaterThan(0);
    expect(left).toBe(0);
  });
});
