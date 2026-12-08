import { EventType, IncrementalSource } from '@rrweb/types';
import type { eventWithTime } from '@rrweb/types';

const now = Date.now();

const fullSnapshot = (offset: number): eventWithTime[] => [
  {
    type: EventType.Meta,
    data: { href: 'about:blank', width: 800, height: 600 },
    timestamp: now + offset,
  },
  {
    type: EventType.FullSnapshot,
    data: {
      node: {
        type: 0,
        childNodes: [
          {
            type: 2,
            tagName: 'html',
            attributes: {},
            childNodes: [
              {
                type: 2,
                tagName: 'head',
                attributes: {},
                childNodes: [],
                id: 3,
              },
              {
                type: 2,
                tagName: 'body',
                attributes: {},
                childNodes: [
                  {
                    type: 2,
                    tagName: 'div',
                    attributes: { id: 'host' },
                    childNodes: [
                      {
                        type: 2,
                        tagName: 'span',
                        attributes: {},
                        childNodes: [],
                        id: 6,
                        isShadow: true,
                      },
                    ],
                    id: 5,
                    isShadowHost: true,
                  },
                ],
                id: 4,
              },
            ],
            id: 2,
          },
        ],
        id: 1,
      },
      initialOffset: { left: 0, top: 0 },
    },
    timestamp: now + offset + 1,
  },
];

const adopt = (
  offset: number,
  id: number,
  styleIds: number[],
  styles: number[],
): eventWithTime => ({
  type: EventType.IncrementalSnapshot,
  data: {
    source: IncrementalSource.AdoptedStyleSheet,
    id,
    styleIds,
    styles: styles.map((styleId) => ({
      styleId,
      rules: [{ rule: `span { order: ${styleId}; }` }],
    })),
  },
  timestamp: now + offset,
});

export const missingSheetEvents: eventWithTime[] = [
  ...fullSnapshot(0),
  adopt(100, 5, [1, 2], [1]),
  adopt(100, 1, [3, 4], [3]),
  {
    type: EventType.Custom,
    data: { tag: 'end', payload: {} },
    timestamp: now + 6000,
  },
];

export const lateSheetEvents: eventWithTime[] = [
  ...fullSnapshot(0),
  adopt(100, 5, [1, 2], [1]),
  adopt(450, 1, [2], [2]),
  {
    type: EventType.Custom,
    data: { tag: 'end', payload: {} },
    timestamp: now + 6000,
  },
];

export const noMissingSheetEvents: eventWithTime[] = [
  ...fullSnapshot(0),
  adopt(100, 5, [1, 2], [1, 2]),
  adopt(100, 1, [3], [3]),
  {
    type: EventType.Custom,
    data: { tag: 'end', payload: {} },
    timestamp: now + 6000,
  },
];
