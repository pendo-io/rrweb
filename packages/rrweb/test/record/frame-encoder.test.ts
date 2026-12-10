import { decode } from 'base64-arraybuffer';
import { FrameEncoder } from '../../src/record/workers/frame-encoder';

class FakeCanvas {
  encodes: Array<{ type?: string; quality?: number }> = [];
  types = ['image/webp', 'image/jpeg', 'image/png'];
  pixels = '';
  drawn = false;
  untouched = '';
  readback = true;
  reads = 0;
  size = [1, 1];
  get width() {
    return this.size[0];
  }
  set width(w: number) {
    this.size[0] = w;
    this.pixels = '';
    this.drawn = false;
  }
  get height() {
    return this.size[1];
  }
  set height(h: number) {
    this.size[1] = h;
    this.pixels = '';
    this.drawn = false;
  }
  getContext() {
    return {
      drawImage: ({ label = '' }: { label?: string }) => {
        if (label === 'tainted') throw new DOMException('', 'SecurityError');
        this.pixels = label;
        this.drawn = true;
      },
      clearRect: () => (this.pixels = ''),
      ...(this.readback && {
        getImageData: (_x: number, _y: number, w: number, h: number) => {
          this.reads++;
          const all = new Uint8ClampedArray(this.width * this.height * 4);
          all.fill(this.pixels ? 255 : 0);
          if (this.pixels.startsWith('~')) all[3] = 128;
          if (this.pixels.endsWith('~')) all[all.length - 1] = 128;
          return { data: all.subarray(0, w * h * 4) };
        },
      }),
    };
  }
  convertToBlob = async (o: { type?: string; quality?: number }) => {
    this.encodes.push(o);
    const type = this.types.includes(o.type) ? o.type : 'image/png';
    const mark = this.drawn ? '' : this.untouched;
    return new Blob([`${this.width}x${this.height}:${this.pixels}${mark}`], {
      type,
    });
  };
}

const text = (r) => new TextDecoder().decode(decode(r.base64));
const WEBP = { type: 'image/webp', quality: 0.4, maxDimension: 480 };
const ERROR = { id: 1, status: 'error', reason: 'encode-error' };

describe('FrameEncoder', () => {
  let canvas: FakeCanvas;
  let encoder: FrameEncoder;
  const run = (id: number, label: string, w = 10, h = 10, opts = {}, skip?) =>
    encoder.encode(id, { label } as never, w, h, { ...WEBP, ...opts }, skip);
  beforeEach(() => {
    vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    canvas = new FakeCanvas();
    encoder = new FrameEncoder(canvas);
  });

  it.each([
    [2000, 1000, 480, '480x240'],
    [1000, 2000, 480, '240x480'],
    [480, 300, 480, '480x300'],
    [320, 180, 480, '320x180'],
    [1001, 333, 480, '480x160'],
    [5000, 1, 480, '480x1'],
    [1, 5000, 480, '1x480'],
    [2000, 1000, undefined, '2000x1000'],
  ])('draws %ix%i with max %s at %s', async (w, h, maxDimension, size) => {
    const frame = await run(1, 'a', w, h, { maxDimension });
    expect(frame).toMatchObject({ type: 'image/webp', width: w, height: h });
    expect(text(frame)).toBe(`${size}:a`);
  });

  it('encodes overlapping requests one at a time', async () => {
    const frames = await Promise.all([run(1, 'a', 2000, 1000), run(2, 'b')]);
    expect(frames.map(text)).toEqual(['480x240:a', '10x10:b']);
  });

  it('never reads pixels back while WebP works', async () => {
    await run(1, 'a');
    await run(1, 'b');
    expect(canvas.reads).toBe(0);
  });

  describe('without WebP', () => {
    beforeEach(() => (canvas.types = ['image/jpeg', 'image/png']));

    it('encodes opaque frames as JPEG at the quality and never retries WebP', async () => {
      expect(await run(1, 'a')).toMatchObject({ type: 'image/jpeg' });
      expect(await run(2, 'b')).toMatchObject({ type: 'image/jpeg' });
      expect(canvas.encodes).toEqual([
        { type: 'image/webp', quality: 0.4 },
        { type: 'image/png', quality: 0.4 },
        { type: 'image/jpeg', quality: 0.4 },
        { type: 'image/jpeg', quality: 0.4 },
      ]);
    });

    it.each([
      ['a frame with transparent pixels', 'a~', true],
      ['a see-through first pixel', '~a', true],
      ['a context without getImageData', 'a', false],
    ])('keeps PNG for %s', async (_name, label, readback) => {
      canvas.readback = readback;
      expect(await run(1, label)).toMatchObject({ type: 'image/png' });
    });

    it('reports tainted when the pixel check is blocked', async () => {
      canvas.getContext = () => ({
        drawImage: () => undefined,
        clearRect: () => undefined,
        getImageData: () => {
          throw new DOMException('', 'SecurityError');
        },
      });
      expect(await run(1, 'a')).toEqual({ ...ERROR, reason: 'tainted' });
    });

    it('keeps JPEG for frames shrunk to fit maxBytes', async () => {
      const encode = canvas.convertToBlob;
      canvas.convertToBlob = async (o) => {
        const blob = await encode(o);
        const { width: w, height: h } = canvas;
        return new Blob([(await blob.text()).padEnd(w * h, '.')], blob);
      };
      const frame = await encoder.encode(
        1,
        { label: 'a' } as never,
        100,
        100,
        WEBP,
        false,
        5000,
      );
      expect(frame).toMatchObject({ status: 'frame', type: 'image/jpeg' });
      expect(text(frame).split('.')[0]).toBe('55x55:a');
      expect(canvas.encodes.map((e) => e.type)).toEqual([
        'image/webp',
        'image/png',
        'image/jpeg',
        'image/jpeg',
      ]);
    });

    it('still reports blank frames', async () => {
      const statuses = [];
      for (const label of ['', 'a', '', 'a', 'b']) {
        statuses.push((await run(1, label, 10, 10, {}, true)).status);
      }
      expect(statuses.join()).toBe('blank,frame,blank,unchanged,frame');
    });
  });

  it('clamps quality to 0-1 and drops non-numbers', async () => {
    for (const quality of [0.4, 1.5, -1, NaN]) {
      await run(1, String(quality), 10, 10, { quality });
    }
    const qualities = canvas.encodes.map((e) => e.quality);
    expect(qualities).toEqual([0.4, 0.4, 1, 1, 0, 0, undefined, undefined]);
  });

  it('reports blank frames and dedupes until forget or reset', async () => {
    const statuses = [];
    for (const step of ['', '', 'a', 'a', 'forget', 'a', 'reset', 'a']) {
      if (step === 'forget' || step === 'reset') encoder[step](1);
      else statuses.push((await run(1, step)).status);
    }
    expect(statuses.join()).toBe('blank,blank,frame,unchanged,frame,frame');
  });

  it.each([
    [true, 'frame,blank,unchanged,blank,blank,frame,blank,unchanged'],
    [false, 'frame,frame,frame,frame,unchanged,frame,frame,frame'],
  ])('skipBlank %s: blank after real frames is %s', async (skip, expected) => {
    const frames = [];
    for (const label of ['a', '', 'a', '', '', 'b', '', 'b']) {
      frames.push(await run(1, label, 10, 10, {}, skip));
    }
    expect(frames.map((f) => f.status).join()).toBe(expected);
    expect([text(frames[0]), text(frames[5])]).toEqual(['10x10:a', '10x10:b']);
    if (skip) expect(frames[1]).toEqual({ id: 1, status: 'blank' });
    else expect(text(frames[1])).toBe('10x10:');
  });

  it('matches a drawn blank frame when untouched canvases encode differently', async () => {
    canvas.untouched = '?';
    expect(await run(1, '', 10, 10, {}, true)).toEqual({
      id: 1,
      status: 'blank',
    });
  });

  it('builds one transparent baseline per size, type and quality', async () => {
    const statuses = [(await run(1, 'a', 1000, 1000)).status];
    for (const maxDimension of [480, 100, 480, 100]) {
      const opts = { maxDimension };
      statuses.push((await run(1, '', 1000, 1000, opts, true)).status);
    }
    const opts = { quality: 0.9 };
    statuses.push((await run(1, '', 1000, 1000, opts, true)).status);
    expect(statuses.join()).toBe('frame,blank,blank,blank,blank,blank');
    expect(canvas.encodes).toHaveLength(9);
    expect(text(await run(1, 'a', 1000, 1000, { maxDimension: 100 }))).toBe(
      '100x100:a',
    );
  });

  it('applies forget and reset after encodes already queued', async () => {
    for (const step of ['forget', 'reset'] as const) {
      const pending = [run(1, 'a'), run(1, 'a')];
      encoder[step](1);
      pending.push(run(1, 'a'));
      const statuses = (await Promise.all(pending)).map((r) => r.status);
      expect(statuses.slice(1).join()).toBe('unchanged,frame');
    }
  });

  it('clears the blank-frame cache on reset', async () => {
    await run(1, '');
    encoder.reset();
    expect((await run(1, '')).status).toBe('blank');
    expect(canvas.encodes.length).toBe(4);
  });

  it.each([
    ['0x10', () => run(1, 'a', 0, 10), ERROR],
    ['10x0', () => run(1, 'a', 10, 0), ERROR],
    ["'9'x9", () => run(1, 'a', '9' as never, 9), ERROR],
    ['tainted', () => run(1, 'tainted'), { ...ERROR, reason: 'tainted' }],
  ])('rejects %s and stays usable', async (_name, act, expected) => {
    expect(await act()).toEqual(expected);
    expect(await run(1, 'a')).toMatchObject({ status: 'frame' });
  });

  it.each([
    ['bmp', () => async () => new Blob([], { type: 'image/bmp' })],
    ['throw', () => () => Promise.reject(new Error())],
  ])('reports encode-error on %s output', async (_name, make) => {
    canvas.convertToBlob = make();
    expect(await run(1, 'a')).toEqual(ERROR);
  });

  it('uses toBlob when convertToBlob is missing', async () => {
    const convert = canvas.convertToBlob;
    Object.assign(canvas, {
      convertToBlob: undefined,
      toBlob: (cb, type, q) => void convert({ type, quality: q }).then(cb),
    });
    expect(await run(1, 'a')).toMatchObject({ status: 'frame' });
  });

  describe('maxBytes', () => {
    const shrink = (id: number, label: string, maxBytes?: number) =>
      encoder.encode(id, { label } as never, 100, 100, WEBP, false, maxBytes);
    beforeEach(() => {
      canvas.convertToBlob = async (o) => {
        canvas.encodes.push(o);
        const { width: w, height: h, pixels } = canvas;
        const body = `${w}x${h}:${pixels}`.padEnd(w * h, '.');
        return new Blob([body], { type: 'image/webp' });
      };
    });

    it('encodes a frame over maxBytes again smaller until it fits', async () => {
      const frame = await shrink(1, 'a', 5000);
      expect(text(frame).split('.')[0]).toBe('55x55:a');
      expect(frame).toMatchObject({ type: 'image/webp', width: 100 });
      expect(await shrink(1, 'a', 5000)).toEqual({
        id: 1,
        status: 'unchanged',
      });
      expect(canvas.encodes.length).toBe(4);
    });

    it('stops after two smaller encodes', async () => {
      const frame = await shrink(1, 'a', 4);
      expect(text(frame).split('.')[0]).toBe('1x1:a');
      expect(canvas.encodes.length).toBe(4);
    });

    it('lets a canvas try again when a smaller encode fails', async () => {
      const ok = canvas.convertToBlob;
      let calls = 0;
      canvas.convertToBlob = async (o) => {
        if (++calls === 3) throw new Error();
        return ok(o);
      };
      expect(await shrink(1, 'a', 5000)).toEqual(ERROR);
      expect(await shrink(1, 'a', 5000)).toMatchObject({ status: 'frame' });
    });

    it.each([undefined, Infinity, 13336, 0, -1, NaN])(
      'keeps one encode for %s',
      async (max) => {
        expect(text(await shrink(1, 'a', max)).length).toBe(10000);
        expect(canvas.encodes.length).toBe(2);
      },
    );
  });
});

describe('canvas worker', () => {
  const posted = [];
  let onmessage: (e: { data: unknown }) => Promise<void>;
  const load = async (offscreen = true) => {
    posted.length = 0;
    vi.resetModules();
    vi.unstubAllGlobals();
    if (offscreen) vi.stubGlobal('OffscreenCanvas', FakeCanvas);
    const self = { onmessage: null, postMessage: (m) => posted.push(m) };
    vi.stubGlobal('self', self);
    await import('../../src/record/workers/image-bitmap-data-url-worker');
    onmessage = self.onmessage;
  };
  const send = async (extra = {}) => {
    const bitmap = { label: 'a', close: vi.fn() };
    const data = { id: 1, bitmap, width: 10, height: 10, ...extra };
    await onmessage({ data: { dataURLOptions: WEBP, ...data } });
    return bitmap.close;
  };
  beforeEach(() => load());
  afterAll(() => vi.unstubAllGlobals());

  it.each([{}, { kind: 'encode' }])('encodes %o, closes bitmap', async (x) => {
    expect(await send(x)).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([expect.objectContaining({ status: 'frame' })]);
  });

  it.each([{ bitmap: 'x' }, { kind: 'draw' }])('fails %o', async (x) => {
    await send(x);
    expect(posted).toEqual([ERROR]);
  });

  it.each([null, { id: '1' }, { kind: 'forget' }])('ignores %o', async (d) => {
    await onmessage({ data: d });
    expect(posted).toEqual([]);
  });

  it('forgets and resets without replying', async () => {
    for (const kind of ['', '', 'forget', '', 'reset', '']) {
      await (kind ? onmessage({ data: { kind, id: 1 } }) : send());
    }
    const statuses = posted.map((m) => m.status);
    expect(statuses.join()).toBe('frame,unchanged,frame,frame');
  });

  it('skips blank pictures only when asked', async () => {
    const blank = () => ({ label: '', close: vi.fn() });
    await send();
    await send({ bitmap: blank(), skipBlank: true });
    await send({ bitmap: blank(), skipBlank: 'yes' });
    expect(posted.map((m) => m.status).join()).toBe('frame,blank,frame');
  });

  it('replies with an error without OffscreenCanvas', async () => {
    await load(false);
    expect(await send()).toHaveBeenCalledTimes(1);
    expect(posted).toEqual([ERROR]);
  });
});
