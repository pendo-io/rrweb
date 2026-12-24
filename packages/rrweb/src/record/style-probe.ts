import type { IWindow } from '@rrweb/types';

export type StyleProbe = {
  sheet: CSSStyleSheet;
  replaceSheet: CSSStyleSheet;
  mediaRule: CSSMediaRule | null;
  supportsRule: CSSSupportsRule | null;
  declaration: CSSStyleDeclaration | null;
};

function createProbeSheet(win: IWindow): CSSStyleSheet | null {
  try {
    return new win.CSSStyleSheet();
  } catch {
    try {
      const doc = win.document.implementation.createHTMLDocument('');
      const style = doc.createElement('style');
      doc.head.appendChild(style);
      return style.sheet;
    } catch {
      return null;
    }
  }
}

function seedRule<T extends CSSRule>(
  sheet: CSSStyleSheet,
  rule: string,
): T | null {
  try {
    return sheet.cssRules[sheet.insertRule(rule, sheet.cssRules.length)] as T;
  } catch {
    return null;
  }
}

export function createStyleProbe(win: IWindow): StyleProbe | null {
  try {
    const sheet = createProbeSheet(win);
    const replaceSheet = createProbeSheet(win);
    if (!sheet || !replaceSheet) return null;
    const styleRule = seedRule<CSSStyleRule>(sheet, 'a{}');
    return {
      sheet,
      replaceSheet,
      mediaRule: seedRule<CSSMediaRule>(sheet, '@media all{}'),
      supportsRule: seedRule<CSSSupportsRule>(
        sheet,
        '@supports (display:block){}',
      ),
      declaration: styleRule ? styleRule.style : null,
    };
  } catch {
    return null;
  }
}
