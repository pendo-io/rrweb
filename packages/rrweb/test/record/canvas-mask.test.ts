import type * as http from 'http';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import {
  EventType,
  IncrementalSource,
  MouseInteractions,
  type eventWithTime,
  type serializedNodeWithId,
} from '@rrweb/types';
import { getServerURL, launchPuppeteer, startServer } from '../utils';

type CanvasNode = { id: number; attributes: Record<string, unknown> };

describe('record canvas mask selector', () => {
  vi.setConfig({ testTimeout: 20_000 });
  let server: http.Server;
  let browser: puppeteer.Browser;
  let page: puppeteer.Page;
  let events: eventWithTime[];

  const collect = (node: serializedNodeWithId): CanvasNode[] =>
    'childNodes' in node
      ? [
          ...('tagName' in node && node.tagName === 'canvas'
            ? [node as unknown as CanvasNode]
            : []),
          ...node.childNodes.flatMap(collect),
        ]
      : [];

  const canvasesById = () =>
    Object.fromEntries(
      events
        .flatMap((e: any) =>
          e.type === EventType.FullSnapshot
            ? collect(e.data.node)
            : (e.data?.adds ?? []).flatMap((a: any) => collect(a.node)),
        )
        .map((c) => [c.attributes.id, c]),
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
    events = [];
    page = await browser.newPage();
    await page.goto(`${getServerURL(server)}/html/blank.html`);
    await page.addScriptTag({
      path: path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
    });
    await page.exposeFunction('emit', (e: eventWithTime) => events.push(e));
  });
  afterEach(() => page.close());

  const record = (options: object) =>
    page.evaluate(async (options) => {
      delete (Element.prototype as any).assignedSlot;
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
      const el = (parent: Node, tag: string, className = '') => {
        const node = parent.ownerDocument!.createElement(tag);
        if (className) node.className = className;
        return parent.appendChild(node);
      };
      const shadow = (parent: Node, className = '') =>
        el(parent, 'div', className).attachShadow({ mode: 'open' });
      const add = (parent: Node, id: string, className = '') => {
        const canvas = el(parent, 'canvas', className) as HTMLCanvasElement;
        canvas.id = id;
        canvas.setAttribute('width', '100');
        canvas.setAttribute('height', '50');
        canvas.getContext('2d')!.fillRect(0, 0, 10, 10);
        return canvas;
      };
      const body = document.body;
      const masked = el(body, 'div', 'mask');
      add(masked, 'inMasked');
      add(body, 'selfMasked', 'mask');
      el(body, 'b', 'label');
      add(body, 'sibling');
      const list = el(body, 'div', 'list');
      el(list, 'span');
      add(shadow(list), 'nthChildHost');
      const root = shadow(body);
      el(root, 'i', 'label');
      add(root, 'shadowSibling');
      add(shadow(body, 'mask'), 'maskedHost');
      add(body, 'plain');
      add(shadow(body), 'plainShadow');
      const slot = (masked: boolean) => {
        const host = el(body, 'div');
        const wrap = el(host.attachShadow({ mode: 'open' }), 'div');
        if (masked) wrap.className = 'mask';
        el(wrap, 'slot');
        return host;
      };
      add(slot(true), 'slotted');
      add(shadow(slot(true)), 'slottedHost');
      add(slot(false), 'plainSlotted');
      const frame = (parent: Node) => {
        const iframe = el(parent, 'iframe') as HTMLIFrameElement;
        iframe.srcdoc = '<body></body>';
        return new Promise<Document>((r) =>
          iframe.addEventListener('load', () => {
            spy(iframe.contentWindow);
            r(iframe.contentDocument!);
          }),
        );
      };
      add((await frame(el(body, 'div', 'mask'))).body, 'inMaskedFrame');
      add((await frame(body)).body, 'plainFrame');
      performance.now = () => 0;
      const { record } = (window as any).rrweb;
      record({
        emit: (window as any).emit,
        recordCanvas: true,
        sampling: { canvas: 2 },
        dataURLOptions: { type: 'image/webp', quality: 0.4, maxDimension: 480 },
        ...options,
      });
      await new Promise((r) => setTimeout(r, 100));
      add(masked, 'addedMasked');
      add(body, 'addedPlain');
      await new Promise((r) => setTimeout(r, 1000));
      return reads;
    }, options);

  const maskedIds = [
    'inMasked',
    'selfMasked',
    'sibling',
    'nthChildHost',
    'shadowSibling',
    'maskedHost',
    'inMaskedFrame',
    'addedMasked',
    'slotted',
    'slottedHost',
  ];
  const plainIds = [
    'plain',
    'plainShadow',
    'plainFrame',
    'addedPlain',
    'plainSlotted',
  ];
  const maskSelector = '.mask,.label + canvas,.list > :nth-child(2)';

  it('records masked canvases as elements but never reads them', async () => {
    const reads = await record({ canvasOptions: { maskSelector } });
    await page.click('#inMasked');
    await page.evaluate(() => new Promise((r) => setTimeout(r, 100)));
    const canvases = canvasesById();
    for (const id of maskedIds) {
      expect(canvases[id].attributes).toEqual({
        id,
        width: '100',
        height: '50',
        ...(id === 'selfMasked' ? { class: 'mask' } : {}),
      });
      expect(reads.filter((r) => r.endsWith(id))).toEqual([]);
    }
    for (const id of plainIds) {
      expect(canvases[id].attributes.rr_dataURL).toEqual(expect.any(String));
    }
    expect(reads).toContain('frame:plain');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: EventType.IncrementalSnapshot,
        data: expect.objectContaining({
          source: IncrementalSource.MouseInteraction,
          type: MouseInteractions.Click,
          id: canvases.inMasked.id,
        }),
      }),
    );
  });

  it('reads every canvas without a mask selector', async () => {
    const reads = await record({});
    const canvases = canvasesById();
    for (const id of [...maskedIds, ...plainIds]) {
      expect(canvases[id].attributes.rr_dataURL).toEqual(expect.any(String));
    }
    expect(reads).toContain('frame:inMasked');
  });

  it('reads no canvas when the mask selector is invalid', async () => {
    const warnings: string[] = [];
    page.on(
      'console',
      (m) => m.type() === 'warning' && warnings.push(m.text()),
    );
    const reads = await record({ canvasOptions: { maskSelector: '!' } });
    expect(warnings).toEqual([expect.stringContaining('maskSelector')]);
    const canvases = canvasesById();
    for (const id of [...maskedIds, ...plainIds]) {
      expect(canvases[id].attributes).not.toHaveProperty('rr_dataURL');
      expect(canvases[id].attributes).not.toHaveProperty('rr_width');
    }
    expect(reads).toEqual([]);
  });

  it('drops draw commands of masked canvases in command mode', async () => {
    await record({ canvasOptions: { maskSelector }, sampling: {} });
    await page.evaluate(() => {
      for (const id of ['inMasked', 'plain'])
        (document.getElementById(id) as HTMLCanvasElement)
          .getContext('2d')!
          .fillRect(0, 0, 5, 5);
      return new Promise((r) => setTimeout(r, 200));
    });
    const canvases = canvasesById();
    const drawn = events
      .filter(
        (e: any) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.CanvasMutation,
      )
      .map((e: any) => e.data.id);
    expect(drawn).toContain(canvases.plain.id);
    expect(drawn).not.toContain(canvases.inMasked.id);
  });

  it('drops draws made before a canvas is attached into a mask', async () => {
    await record({ canvasOptions: { maskSelector }, sampling: {} });
    await page.evaluate(async () => {
      const canvas = document.createElement('canvas');
      canvas.id = 'lateMasked';
      canvas.getContext('2d')!.fillText('secret', 0, 10);
      await new Promise((r) => setTimeout(r, 60));
      document.querySelector('div.mask')!.appendChild(canvas);
      return new Promise((r) => setTimeout(r, 200));
    });
    const { id } = canvasesById().lateMasked;
    expect(JSON.stringify(events)).not.toContain('secret');
    expect(
      events.filter(
        (e: any) =>
          e.data?.source === IncrementalSource.CanvasMutation &&
          e.data.id === id,
      ),
    ).toEqual([]);
  });

  it('advertises the option', async () => {
    expect(
      await page.evaluate(
        () => (window as any).rrweb.record.supportsCanvasMaskSelector,
      ),
    ).toBe(true);
  });
});
