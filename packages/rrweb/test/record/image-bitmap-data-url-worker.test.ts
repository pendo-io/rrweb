/**
 * @vitest-environment jsdom
 */
import { vi } from 'vitest';

const encode = vi.fn();
vi.mock('../../src/record/workers/frame-encoder', () => ({
  FrameEncoder: function () {
    return { encode };
  },
}));

let post: ReturnType<typeof vi.fn>;
const send = (data: object) =>
  (self.onmessage as (e: object) => Promise<void>)({ data });

beforeAll(async () => {
  vi.stubGlobal('OffscreenCanvas', function () {});
  await import('../../src/record/workers/image-bitmap-data-url-worker');
});
beforeEach(() => {
  post = vi.fn();
  self.postMessage = post as never;
  encode.mockResolvedValue({ id: 1, status: 'unchanged' });
});

describe('canvas worker', () => {
  const request = { kind: 'encode', id: 1, width: 1, height: 1 };

  it('echoes the request seq on a reply', async () => {
    await send({ ...request, seq: 7, bitmap: { close: vi.fn() } });
    expect(post).toHaveBeenCalledWith({ id: 1, status: 'unchanged', seq: 7 });
  });

  it.each([
    [9, 9],
    ['9', undefined],
  ])('passes maxBytes %j to the encoder as %s', async (maxBytes, expected) => {
    await send({ ...request, maxBytes, bitmap: { close: vi.fn() } });
    expect(encode.mock.lastCall![6]).toBe(expected);
  });

  it('echoes the request seq on an error', async () => {
    await send({ ...request, seq: 8 });
    expect(post).toHaveBeenCalledWith({
      id: 1,
      status: 'error',
      reason: 'encode-error',
      seq: 8,
    });
  });
});
