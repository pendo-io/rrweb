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

  const secrets = ['title', 'aria', 'data', 'fallback', 'child'];
  const canvasHtml = (id: string, extra = '') =>
    `<canvas id="${id}" ${extra} width="100" height="50" style="width: 200px;" title="${id}-title" aria-label="${id}-aria" data-v="${id}-data" role="img"><p>${id}-fallback <b>${id}-child</b></p></canvas>`;
  const layout = (id: string, extra = {}) => ({
    id,
    width: '100',
    height: '50',
    style: 'width: 200px;',
    title: '',
    'aria-label': '',
    'data-v': '',
    role: '',
    ...extra,
  });
  const leaked = (id: string, from: unknown = events) =>
    secrets.filter((s) => JSON.stringify(from).includes(`${id}-${s}`));
  const wait = () =>
    page.evaluate(() => new Promise((r) => setTimeout(r, 150)));
  const recordHtml = async (html: string, options: object, frame = '') => {
    await page.evaluate(
      async (html, options, frame) => {
        document.body.innerHTML = html;
        const iframe = document.querySelector('iframe');
        if (iframe) {
          iframe.srcdoc = frame;
          await new Promise((r) => iframe.addEventListener('load', r));
        }
        (window as any).rrweb.record({
          emit: (window as any).emit,
          recordCanvas: true,
          sampling: { canvas: 2 },
          ...options,
        });
      },
      html,
      options,
      frame,
    );
    await wait();
  };
  const mutations = () =>
    events.filter(
      (e: any) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.Mutation,
    ) as any[];
  const attributeChanges = (id: number) =>
    mutations()
      .flatMap((e) => e.data.attributes)
      .filter((a) => a.id === id)
      .reduce((all, a) => ({ ...all, ...a.attributes }), {});
  const addsUnder = (id: number) =>
    mutations()
      .flatMap((e) => e.data.adds)
      .filter((a) => a.parentId === id);
  const masked = { canvasOptions: { maskSelector: '.mask' } };

  it('keeps only layout attributes and no children on masked canvases', async () => {
    await recordHtml(
      `<style>.mask { border: 3px solid red; }</style>${canvasHtml(
        'self',
        'class="mask"',
      )}<div class="mask" title="wrapper-title">${canvasHtml(
        'inside',
      )}</div>${canvasHtml('gone', 'class="mask" hidden')}${canvasHtml(
        'plain',
      )}<div class="mask"><iframe></iframe></div>`,
      masked,
      canvasHtml('framed'),
    );
    await page.click('#self');
    await wait();
    const canvases = canvasesById();
    expect(canvases.self.attributes).toEqual(layout('self', { class: 'mask' }));
    expect(canvases.inside.attributes).toEqual(layout('inside'));
    expect(canvases.framed.attributes).toEqual(layout('framed'));
    expect(canvases.gone.attributes).toEqual(
      layout('gone', { class: 'mask', hidden: '' }),
    );
    for (const id of ['self', 'inside', 'framed', 'gone']) {
      expect((canvases[id] as any).childNodes).toEqual([]);
      expect(leaked(id)).toEqual([]);
    }
    expect(JSON.stringify(events)).toContain('wrapper-title');
    expect(canvases.plain.attributes).toMatchObject({
      title: 'plain-title',
      'aria-label': 'plain-aria',
      'data-v': 'plain-data',
      role: 'img',
    });
    expect(leaked('plain')).toEqual(secrets);
    expect(events).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          source: IncrementalSource.MouseInteraction,
          type: MouseInteractions.Click,
          id: canvases.self.id,
        }),
      }),
    );
    const boxes = await page.evaluate(async (events) => {
      const rect = (doc: Document) =>
        ['self', 'inside', 'gone'].map((id) => {
          const { width, height } = doc
            .getElementById(id)!
            .getBoundingClientRect();
          return [width, height];
        });
      const original = rect(document);
      const replayer = new (window as any).rrweb.Replayer(events, {
        UNSAFE_replayCanvas: true,
      });
      replayer.pause(events[events.length - 1].timestamp - events[0].timestamp);
      return { original, replayed: rect(replayer.iframe.contentDocument) };
    }, events);
    expect(boxes.original[0]).toEqual([206, 106]);
    expect(boxes.replayed).toEqual(boxes.original);
  });

  it('drops attribute changes outside the list on masked canvases', async () => {
    await recordHtml(
      canvasHtml('self', 'class="mask"') +
        canvasHtml('later') +
        canvasHtml('plain'),
      masked,
    );
    await page.evaluate(() => {
      const change = (id: string, mask?: boolean) => {
        const c = document.getElementById(id)!;
        c.setAttributeNS('urn:x', 'hidden', `${id}-ns1`);
        if (mask !== undefined) c.classList.toggle('mask', mask);
        for (const [name, value] of [
          ['title', 'title2'],
          ['aria-label', 'aria2'],
          ['data-v', 'data2'],
          ['data-new', 'data3'],
        ])
          c.setAttribute(name, `${id}-${value}`);
        c.setAttribute('width', '120');
        c.setAttribute('height', '60');
        c.id = id;
        c.hidden = true;
        c.style.height = '60px';
      };
      change('self');
      change('later', true);
      change('plain');
      const p = document.querySelector('#later p') as HTMLElement;
      p.title = 'later-p2';
      p.firstChild!.textContent = 'later-text2';
      p.append('later-add2');
    });
    await wait();
    const canvases = canvasesById();
    const allowed = ['class', 'height', 'hidden', 'style', 'width'];
    const emptied = ['aria-label', 'data-new', 'data-v', 'title'];
    for (const id of ['self', 'later']) {
      const changes = attributeChanges(canvases[id].id);
      for (const a of [...emptied, 'hidden']) expect(changes[a]).toBe('');
      expect(Object.keys(changes).sort()).toEqual(
        [...allowed, ...emptied]
          .filter((a) => id === 'later' || a !== 'class')
          .sort(),
      );
    }
    expect(attributeChanges(canvases.plain.id)).toMatchObject({
      title: 'plain-title2',
      'data-new': 'plain-data3',
    });
    expect(JSON.stringify(mutations())).not.toMatch(/(self|later)-\w+\d/);
    await page.evaluate(() => {
      const c = document.getElementById('self')!;
      c.classList.remove('mask');
      c.title = 'self-unmasked';
    });
    await wait();
    expect(attributeChanges(canvases.self.id)).toMatchObject({
      class: '',
      title: 'self-unmasked',
    });
  });

  it('drops child nodes added to or moved with masked canvases', async () => {
    await recordHtml(
      `<div class="mask" id="box"></div>${canvasHtml(
        'self',
        'class="mask"',
      )}${canvasHtml('moved')}${canvasHtml('plain')}`,
      masked,
    );
    const before = events.length;
    await page.evaluate((html) => {
      document.getElementById('box')!.insertAdjacentHTML('beforeend', html);
      for (const id of ['self', 'plain', 'late']) {
        const p = document.createElement('p');
        p.textContent = `${id}-appended`;
        document.getElementById(id)!.appendChild(p);
      }
      document
        .getElementById('box')!
        .appendChild(document.getElementById('moved')!);
      document.querySelector('#moved b')!.textContent = 'moved-appended';
    }, canvasHtml('late'));
    await wait();
    const later = events.slice(before);
    const canvases = canvasesById();
    expect(canvases.late.attributes).toEqual(layout('late'));
    expect(canvases.moved.attributes).toEqual(layout('moved'));
    for (const id of ['self', 'late', 'moved']) {
      expect(addsUnder(canvases[id].id)).toEqual([]);
      expect(leaked(id, later)).toEqual([]);
      expect(JSON.stringify(later)).not.toContain(`${id}-appended`);
    }
    expect(addsUnder(canvases.plain.id)).toHaveLength(1);
    expect(JSON.stringify(later)).toContain('plain-appended');
  });

  it('keeps every attribute and child without a mask selector', async () => {
    await recordHtml(canvasHtml('self', 'class="mask"'), {});
    expect(canvasesById().self.attributes).toMatchObject({
      title: 'self-title',
      'aria-label': 'self-aria',
    });
    expect(leaked('self')).toEqual(secrets);
  });

  it('strips every canvas when the mask selector is invalid', async () => {
    await recordHtml(canvasHtml('plain'), {
      canvasOptions: { maskSelector: '!' },
    });
    expect(canvasesById().plain.attributes).toEqual(layout('plain'));
    expect(leaked('plain')).toEqual([]);
  });

  it('strips masked canvases when canvas recording is off', async () => {
    await recordHtml(canvasHtml('self', 'class="mask"'), {
      ...masked,
      recordCanvas: false,
    });
    expect(canvasesById().self.attributes).toEqual(
      layout('self', { class: 'mask' }),
    );
    expect(leaked('self')).toEqual([]);
  });

  it('advertises the option', async () => {
    expect(
      await page.evaluate(
        () => (window as any).rrweb.record.supportsCanvasMaskSelector,
      ),
    ).toBe(true);
  });
});
