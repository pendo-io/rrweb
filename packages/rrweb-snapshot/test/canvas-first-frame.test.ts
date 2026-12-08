/**
 * @vitest-environment jsdom
 */
import { describe, expect, it } from 'vitest';
import {
  closeFirstFrameSlots,
  resetFirstFrameSlots,
  takeFirstFrameSlot,
  withIframeFirstFrameSlots,
} from '../src/canvas-first-frame';

describe('iframe first-picture slots', () => {
  const frameDoc = document.implementation.createHTMLDocument();
  const take = (doc: Document) =>
    takeFirstFrameSlot(doc.createElement('canvas'));
  const inFrame = (fn: () => unknown) =>
    withIframeFirstFrameSlots(frameDoc, fn);
  const leave = (slots: number) => {
    resetFirstFrameSlots(slots);
    closeFirstFrameSlots();
  };

  it('gives the slots only to canvases of the iframe document', () => {
    leave(1);
    expect(inFrame(() => take(document))).toBe(false);
    expect(inFrame(() => take(frameDoc))).toBe(true);
  });

  it('closes the slots when the iframe serialization throws', () => {
    leave(1);
    expect(() =>
      inFrame(() => {
        throw new Error('serialize');
      }),
    ).toThrow('serialize');
    expect(take(frameDoc)).toBe(false);
    expect(inFrame(() => take(frameDoc))).toBe(true);
  });

  it('keeps the slots of a full snapshot taken during the iframe serialization', () => {
    leave(1);
    inFrame(() => leave(2));
    expect(inFrame(() => take(frameDoc))).toBe(true);
    expect(inFrame(() => take(frameDoc))).toBe(true);
    expect(inFrame(() => take(frameDoc))).toBe(false);
  });
});
