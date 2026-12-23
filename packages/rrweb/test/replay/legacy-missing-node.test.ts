/**
 * @vitest-environment jsdom
 */
import { vi } from 'vitest';
import { EventType, IncrementalSource, NodeType } from '@rrweb/types';
import type { eventWithTime } from '@rrweb/types';
import { Replayer } from '../../src/replay';

const BODY_ID = 4;
const IMG_ID = 99;

const events: eventWithTime[] = [
  { type: EventType.DomContentLoaded, data: {}, timestamp: 0 },
  {
    type: EventType.Meta,
    data: { href: 'http://localhost', width: 1000, height: 800 },
    timestamp: 0,
  },
  {
    type: EventType.FullSnapshot,
    data: {
      node: {
        type: NodeType.Document,
        id: 1,
        childNodes: [
          {
            type: NodeType.Element,
            tagName: 'html',
            attributes: {},
            id: 2,
            childNodes: [
              {
                type: NodeType.Element,
                tagName: 'head',
                attributes: {},
                id: 3,
                childNodes: [],
              },
              {
                type: NodeType.Element,
                tagName: 'body',
                attributes: {},
                id: BODY_ID,
                childNodes: [],
              },
            ],
          },
        ],
      },
      initialOffset: { left: 0, top: 0 },
    },
    timestamp: 1,
  },
  {
    type: EventType.IncrementalSnapshot,
    data: {
      source: IncrementalSource.Mutation,
      texts: [],
      attributes: [],
      removes: [],
      adds: [
        {
          parentId: BODY_ID,
          previousId: -1,
          nextId: null,
          node: {
            type: NodeType.Element,
            tagName: 'img',
            attributes: { onerror: 'alert(1)', src: 'x' },
            id: IMG_ID,
            childNodes: [],
          },
        },
      ],
    },
    timestamp: 100,
  },
];

describe('legacy missing nodes', () => {
  // jsdom has no HTMLIFrameElement.sandbox; the rebuild guard reads it to verify the sandbox.
  beforeAll(() => {
    Object.defineProperty(HTMLIFrameElement.prototype, 'sandbox', {
      configurable: true,
      get(this: HTMLIFrameElement) {
        return (this.getAttribute('sandbox') || '')
          .split(/\s+/)
          .filter(Boolean);
      },
    });
  });

  afterAll(() => {
    delete (HTMLIFrameElement.prototype as { sandbox?: unknown }).sandbox;
  });

  it('materialises unresolved -1 sibling adds inside the sandboxed document on fast-forward', () => {
    const replayer = new Replayer(events, { showWarning: false });
    const sandboxedDocument = replayer.iframe.contentDocument!;
    replayer.iframe.contentWindow!.scrollTo = () => {};
    const hostCreateElement = vi.spyOn(document, 'createElement');

    replayer.pause(200);

    const retryMap = (
      replayer as unknown as {
        legacy_missingNodeRetryMap: Record<number, { node: Node }>;
      }
    ).legacy_missingNodeRetryMap;
    const img = retryMap[IMG_ID].node as HTMLElement;

    expect(img.tagName).toBe('IMG');
    expect(img.ownerDocument).toBe(sandboxedDocument);
    expect(img.ownerDocument).not.toBe(document);
    expect(img.getAttribute('onerror')).toBe('alert(1)');
    expect(hostCreateElement).not.toHaveBeenCalledWith('img');
    expect(hostCreateElement).not.toHaveBeenCalledWith('IMG');

    hostCreateElement.mockRestore();
    replayer.destroy();
  });
});
