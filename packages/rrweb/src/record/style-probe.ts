import type { IWindow } from '@rrweb/types';
import type { HookProbe } from './hook-guard';

const PROBE_CSS = 'a{color:red}@media all{b{}}';

function createProbeSheet(win: IWindow): CSSStyleSheet {
  try {
    const sheet = new win.CSSStyleSheet();
    sheet.replaceSync(PROBE_CSS);
    return sheet;
  } catch {
    const doc = win.document.implementation.createHTMLDocument('');
    const style = doc.createElement('style');
    style.textContent = PROBE_CSS;
    doc.head.appendChild(style);
    return style.sheet as CSSStyleSheet;
  }
}

export const styleProbes = {
  insertRule: (win: IWindow): HookProbe => ({
    target: createProbeSheet(win),
    args: ['b{}', 0],
    result: 0,
  }),
  deleteRule: (win: IWindow): HookProbe => ({
    target: createProbeSheet(win),
    args: [0],
  }),
  replace: (win: IWindow): HookProbe => {
    const target = new win.CSSStyleSheet();
    return { target, args: [''], result: Promise.resolve(target) };
  },
  replaceSync: (win: IWindow): HookProbe => ({
    target: createProbeSheet(win),
    args: [''],
  }),
  nestedInsertRule: (win: IWindow): HookProbe => ({
    target: createProbeSheet(win).cssRules[1],
    args: ['b{}', 0],
    result: 0,
  }),
  nestedDeleteRule: (win: IWindow): HookProbe => ({
    target: createProbeSheet(win).cssRules[1],
    args: [0],
  }),
  setProperty: (win: IWindow): HookProbe => ({
    target: (createProbeSheet(win).cssRules[0] as CSSStyleRule).style,
    args: ['color', 'red', ''],
  }),
  removeProperty: (win: IWindow): HookProbe => ({
    target: (createProbeSheet(win).cssRules[0] as CSSStyleRule).style,
    args: ['color'],
    result: 'red',
  }),
};
