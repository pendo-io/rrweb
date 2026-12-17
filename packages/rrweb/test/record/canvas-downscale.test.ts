import type * as http from 'http';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import {
  EventType,
  IncrementalSource,
  type eventWithTime,
  type serializedNodeWithId,
} from '@rrweb/types';
import { getServerURL, launchPuppeteer, startServer } from '../utils';

type Picture = { src: string; type?: string };

describe('record canvas downscale', () => {
  vi.setConfig({ testTimeout: 20_000 });
  let server: http.Server;
  let browser: puppeteer.Browser;
  let page: puppeteer.Page;
  let events: eventWithTime[];

  const firstFrame = (node: serializedNodeWithId): string[] =>
    'childNodes' in node
      ? [
          ...('tagName' in node &&
          node.tagName === 'canvas' &&
          node.attributes.rr_dataURL
            ? [node.attributes.rr_dataURL as string]
            : []),
          ...node.childNodes.flatMap(firstFrame),
        ]
      : [];

  const pictures = (): { first: Picture; frame: Picture } => {
    const snapshot = events.find((e) => e.type === EventType.FullSnapshot)!;
    const mutation = events.find(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.CanvasMutation,
    ) as any;
    const blob = mutation.data.commands[1].args[0].args[0];
    return {
      first: { src: firstFrame(snapshot.data.node as serializedNodeWithId)[0] },
      frame: { src: blob.data[0].base64, type: blob.type },
    };
  };

  const record = (width: number, height: number, type: string) =>
    page.evaluate(
      async (width, height, type) => {
        const canvas = document.createElement('canvas');
        Object.assign(canvas, { width, height });
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = '#333';
        for (let x = 11; x < width - 11; x += 37) ctx.fillRect(x, 0, 1, height);
        ctx.fillRect(width - 1, 0, 1, height);
        ctx.fillRect(0, height - 1, width, 1);
        document.body.appendChild(canvas);
        (window as any).rrweb.record({
          emit: (window as any).emit,
          recordCanvas: true,
          sampling: { canvas: 4 },
          dataURLOptions: { type, quality: 0.4, maxDimension: 480 },
        });
        await new Promise((r) => setTimeout(r, 1000));
      },
      width,
      height,
      type,
    );

  const lineContrast = (picture: Picture, width: number) =>
    page.evaluate(
      async ({ src, type }, width) => {
        const blob = type
          ? new Blob([Uint8Array.from(atob(src), (c) => c.charCodeAt(0))], {
              type,
            })
          : await (await fetch(src)).blob();
        const bitmap = await createImageBitmap(blob);
        const { width: w, height: h } = bitmap;
        const ctx = new OffscreenCanvas(w, h).getContext('2d')!;
        ctx.drawImage(bitmap, 0, 0);
        const data = ctx.getImageData(0, 0, w, h).data;
        const scale = w / width;
        const ratios: number[] = [];
        for (let x = 11; x < width - 11; x += 37) {
          const cx = Math.round((x + 0.5) * scale - 0.5);
          let darkest = 255;
          for (let px = cx - 1; px <= cx + 1; px++) {
            let sum = 0;
            for (let y = 0; y < h; y++) sum += data[(y * w + px) * 4];
            darkest = Math.min(darkest, sum / h);
          }
          ratios.push((255 - darkest) / (255 - 0x33) / scale);
        }
        const col = (px: number) => {
          let sum = 0;
          for (let y = 0; y < h; y++) sum += data[(y * w + px) * 4];
          return sum / h;
        };
        const row = (py: number) => {
          let sum = 0;
          for (let x = 0; x < w; x++) sum += data[(py * w + x) * 4];
          return sum / w;
        };
        const dark = (v: number) => (255 - v) / (255 - 0x33) / scale;
        return {
          size: `${w}x${h}`,
          ratios,
          right: dark(Math.min(col(w - 1), col(w - 2))),
          bottom: dark(Math.min(row(h - 1), row(h - 2))),
        };
      },
      picture,
      width,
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

  for (const [width, height, lines, pictureSize] of [
    [2400, 1500, 65, '480x300'],
    [912, 570, 25, '480x300'],
    [2401, 1501, 65, '480x300'],
    [1919, 1199, 52, '480x300'],
    [3841, 2161, 104, '480x270'],
    [1201, 751, 32, '480x300'],
  ] as [number, number, number, string][]) {
    for (const type of ['image/png', 'image/webp']) {
      it(`keeps every 1 px line of a ${width}x${height} canvas at 480 px (${type})`, async () => {
        await record(width, height, type);
        const { first, frame } = pictures();
        for (const picture of [first, frame]) {
          const { size, ratios, right, bottom } = await lineContrast(
            picture,
            width,
          );
          expect(size).toBe(pictureSize);
          expect(ratios).toHaveLength(lines);
          expect(Math.min(...ratios, right, bottom)).toBeGreaterThanOrEqual(
            0.3,
          );
        }
      });
    }
  }

  const scratchDraws = (width: number, height: number) =>
    page.evaluate(
      (width, height) => {
        const canvas = document.createElement('canvas');
        Object.assign(canvas, { width, height });
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, width, height);
        ctx.fillStyle = '#333';
        for (let x = 11; x < width - 11; x += 37) ctx.fillRect(x, 0, 1, height);
        document.body.appendChild(canvas);
        const draws: string[] = [];
        const { drawImage } = CanvasRenderingContext2D.prototype;
        CanvasRenderingContext2D.prototype.drawImage = function (
          this: CanvasRenderingContext2D,
          ...args: any[]
        ) {
          if ((this.canvas as any).__rrwebScratch)
            draws.push(
              `${(args[0] as HTMLCanvasElement).width}x${
                (args[0] as HTMLCanvasElement).height
              }>${this.canvas.width}x${this.canvas.height}`,
            );
          return (drawImage as any).apply(this, args);
        };
        (window as any).rrweb.record({
          emit: (window as any).emit,
          recordCanvas: true,
          dataURLOptions: {
            type: 'image/png',
            quality: 0.4,
            maxDimension: 480,
          },
        });
        CanvasRenderingContext2D.prototype.drawImage = drawImage;
        return draws;
      },
      width,
      height,
    );

  for (const [width, height, size] of [
    [4001, 4000, '480x480'],
    [8000, 5000, '480x300'],
    [20000, 1000, '480x24'],
  ] as [number, number, string][]) {
    it(`takes the first picture of a ${width}x${height} canvas in one draw`, async () => {
      const draws = await scratchDraws(width, height);
      expect(draws).toEqual([`${width}x${height}>${size}`]);
      const snapshot = events.find((e) => e.type === EventType.FullSnapshot)!;
      const [src] = firstFrame(snapshot.data.node as serializedNodeWithId);
      expect(src).toMatch(/^data:image\/png/);
      const { size: got } = await lineContrast({ src }, width);
      expect(got).toBe(size);
    });
  }

  it('keeps the step-by-step first picture of a canvas at the 16 MP cap', async () => {
    const draws = await scratchDraws(4000, 4000);
    expect(draws.length).toBeGreaterThan(2);
    expect(draws[0]).toBe('4000x4000>2000x2000');
    expect(draws.at(-1)).toMatch(/>480x480$/);
  });

  it('keeps a canvas at the picture size pixel for pixel', async () => {
    await record(480, 300, 'image/png');
    const { first, frame } = pictures();
    for (const picture of [first, frame]) {
      const { size, ratios } = await lineContrast(picture, 480);
      expect(size).toBe('480x300');
      expect(ratios.every((r) => Math.abs(r - 1) < 1e-9)).toBe(true);
    }
  });

  it('records no smoothing change made on rrweb scratch canvases', async () => {
    await page.evaluate(async () => {
      (window as any).rrweb.record({
        emit: (window as any).emit,
        recordCanvas: true,
      });
      for (const id of ['page', 'scratch']) {
        const canvas = document.createElement('canvas');
        Object.assign(canvas, { id, __rrwebScratch: id === 'scratch' });
        document.body.appendChild(canvas);
      }
      await new Promise((r) => setTimeout(r, 50));
      for (const canvas of document.querySelectorAll('canvas'))
        canvas.getContext('2d')!.imageSmoothingQuality = 'high';
      await new Promise((r) => setTimeout(r, 200));
    });
    const setters = events.flatMap((e: any) =>
      e.type === EventType.IncrementalSnapshot &&
      e.data.source === IncrementalSource.CanvasMutation
        ? e.data.commands.map((c: any) => c.property)
        : [],
    );
    expect(setters).toEqual(['imageSmoothingQuality']);
  });
});
