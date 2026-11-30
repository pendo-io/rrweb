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
});
