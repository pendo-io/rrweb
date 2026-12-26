/**
 * @vitest-environment jsdom
 */
import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import snapshot, {
  _isBlockedElement,
  ignoreAttribute,
  isCanvasMasked,
  serializeNodeWithId,
} from '../src/snapshot';
import { elementNode, serializedNodeWithId } from '@rrweb/types';
import { Mirror, absolutifyURLs } from '../src/utils';

const serializeNode = (node: Node): serializedNodeWithId | null => {
  return serializeNodeWithId(node, {
    doc: document,
    mirror: new Mirror(),
    blockClass: 'blockblock',
    blockSelector: null,
    hideSelector: null,
    maskTextClass: 'maskmask',
    maskTextSelector: null,
    skipChild: false,
    inlineStylesheet: true,
    maskTextFn: undefined,
    maskInputFn: undefined,
    slimDOMOptions: {},
  });
};

describe('absolute url to stylesheet', () => {
  const href = 'http://localhost/css/style.css';

  it('can handle relative path', () => {
    expect(absolutifyURLs('url(a.jpg)', href)).toEqual(
      `url(http://localhost/css/a.jpg)`,
    );
  });

  it('can handle same level path', () => {
    expect(absolutifyURLs('url("./a.jpg")', href)).toEqual(
      `url("http://localhost/css/a.jpg")`,
    );
  });

  it('can handle parent level path', () => {
    expect(absolutifyURLs('url("../a.jpg")', href)).toEqual(
      `url("http://localhost/a.jpg")`,
    );
  });

  it('can handle hashes', () => {
    expect(absolutifyURLs('url("../a.jpg#c/d")', href + '#e/f')).toEqual(
      `url("http://localhost/a.jpg#c/d")`,
    );
  });

  it('can handle absolute path', () => {
    expect(absolutifyURLs('url("/a.jpg")', href)).toEqual(
      `url("http://localhost/a.jpg")`,
    );
  });

  it('can handle external path', () => {
    expect(absolutifyURLs('url("http://localhost/a.jpg")', href)).toEqual(
      `url("http://localhost/a.jpg")`,
    );
  });

  it('can handle single quote path', () => {
    expect(absolutifyURLs(`url('./a.jpg')`, href)).toEqual(
      `url('http://localhost/css/a.jpg')`,
    );
  });

  it('can handle no quote path', () => {
    expect(absolutifyURLs('url(./a.jpg)', href)).toEqual(
      `url(http://localhost/css/a.jpg)`,
    );
  });

  it('can handle multiple no quote paths', () => {
    expect(
      absolutifyURLs(
        'background-image: url(images/b.jpg);background: #aabbcc url(images/a.jpg) 50% 50% repeat;',
        href,
      ),
    ).toEqual(
      `background-image: url(http://localhost/css/images/b.jpg);` +
        `background: #aabbcc url(http://localhost/css/images/a.jpg) 50% 50% repeat;`,
    );
  });

  it('can handle data url image', () => {
    expect(absolutifyURLs('url(data:image/gif;base64,ABC)', href)).toEqual(
      'url(data:image/gif;base64,ABC)',
    );
    expect(
      absolutifyURLs(
        'url(data:application/font-woff;base64,d09GMgABAAAAAAm)',
        href,
      ),
    ).toEqual('url(data:application/font-woff;base64,d09GMgABAAAAAAm)');
  });

  it('preserves quotes around inline svgs with spaces', () => {
    expect(
      absolutifyURLs(
        "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Cpath fill='%2328a745' d='M3'/%3E%3C/svg%3E\")",
        href,
      ),
    ).toEqual(
      "url(\"data:image/svg+xml;charset=utf-8,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Cpath fill='%2328a745' d='M3'/%3E%3C/svg%3E\")",
    );
    expect(
      absolutifyURLs(
        'url(\'data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>\')',
        href,
      ),
    ).toEqual(
      'url(\'data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>\')',
    );
    expect(
      absolutifyURLs(
        'url("data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>")',
        href,
      ),
    ).toEqual(
      'url("data:image/svg+xml;utf8,<svg width="28" height="32" viewBox="0 0 28 32" xmlns="http://www.w3.org/2000/svg"><path d="M27 14C28" fill="white"/></svg>")',
    );
  });
  it('can handle empty path', () => {
    expect(absolutifyURLs(`url('')`, href)).toEqual(`url('')`);
  });
});

describe('isBlockedElement()', () => {
  const subject = (html: string, opt: any = {}) =>
    _isBlockedElement(render(html), 'rr-block', opt.blockSelector);

  const render = (html: string): HTMLElement =>
    JSDOM.fragment(html).querySelector('div')!;

  it('can handle empty elements', () => {
    expect(subject('<div />')).toEqual(false);
  });

  it('blocks prohibited className', () => {
    expect(subject('<div class="foo rr-block bar" />')).toEqual(true);
  });

  it('does not block random data selector', () => {
    expect(subject('<div data-rr-block />')).toEqual(false);
  });

  it('blocks blocked selector', () => {
    expect(
      subject('<div data-rr-block />', { blockSelector: '[data-rr-block]' }),
    ).toEqual(true);
  });
});

describe('hideSelector', () => {
  const render = (html: string): HTMLElement =>
    JSDOM.fragment(html).querySelector('div')!;

  const serialize = (
    node: Node,
    blockSelector: string | null,
    hideSelector: string | null,
  ): serializedNodeWithId | null => {
    return serializeNodeWithId(node, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'blockblock',
      blockSelector,
      hideSelector,
      maskTextClass: 'maskmask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      slimDOMOptions: {},
    });
  };

  it('sets rr_display and preserves existing classes when element matches both blockSelector and hideSelector', () => {
    const el = render(
      '<div class="foo bar sensitive" data-value="secret"></div>',
    );
    const result = serialize(el, '.sensitive', '.sensitive');

    expect(result).toBeTruthy();
    expect((result as any).attributes.class).toBe('foo bar sensitive');
    expect((result as any).attributes.rr_display).toBe('none');
    // should only have rr_display, not rr_width/rr_height
    expect((result as any).attributes.rr_width).toBeUndefined();
    expect((result as any).attributes.rr_height).toBeUndefined();
  });

  it('does not hide element if it only matches hideSelector but not blockSelector', () => {
    const el = render('<div class="sensitive"></div>');
    const result = serialize(el, '.other', '.sensitive');

    expect(result).toBeTruthy();
    expect((result as any).attributes.rr_display).toBeUndefined();
  });

  it('blocks with rr_width/rr_height if element matches blockSelector but not hideSelector', () => {
    const el = render('<div class="blocked"></div>');
    const result = serialize(el, '.blocked', '.hidden');

    expect(result).toBeTruthy();
    expect((result as any).attributes.rr_width).toBeDefined();
    expect((result as any).attributes.rr_height).toBeDefined();
    expect((result as any).attributes.rr_display).toBeUndefined();
  });

  it('handles complex selectors', () => {
    const el = render('<div data-sensitive="true" class="user-data"></div>');
    const result = serialize(
      el,
      '[data-sensitive], .user-data',
      '[data-sensitive]',
    );

    expect(result).toBeTruthy();
    expect((result as any).attributes.rr_display).toBe('none');
    expect((result as any).attributes.class).toBe('user-data');
  });

  it('does nothing when hideSelector is null', () => {
    const el = render('<div class="sensitive"></div>');
    const result = serialize(el, '.sensitive', null);

    expect(result).toBeTruthy();
    expect((result as any).attributes.rr_width).toBeDefined();
    expect((result as any).attributes.rr_display).toBeUndefined();
  });

  it('sets rr_display even when element has no existing class', () => {
    const el = render('<div id="test"></div>');
    const result = serialize(el, '#test', '#test');

    expect(result).toBeTruthy();
    expect((result as any).attributes.rr_display).toBe('none');
    expect((result as any).attributes.class).toBeUndefined();
  });
});

describe('ignoreAttribute()', () => {
  it('ignores autoplay on lowercase media tag names', () => {
    expect(ignoreAttribute('video', 'autoplay', '')).toEqual(true);
    expect(ignoreAttribute('audio', 'autoplay', '')).toEqual(true);
  });

  it('ignores autoplay regardless of attribute-name case', () => {
    expect(ignoreAttribute('video', 'AUTOPLAY', '')).toEqual(true);
    expect(ignoreAttribute('audio', 'AutoPlay', '')).toEqual(true);
  });

  it('does not ignore other attributes or other elements', () => {
    expect(ignoreAttribute('video', 'src', '')).toEqual(false);
    expect(ignoreAttribute('div', 'autoplay', '')).toEqual(false);
  });
});

describe('style elements', () => {
  const render = (html: string): HTMLStyleElement => {
    document.write(html);
    return document.querySelector('style')!;
  };

  it('should serialize all rules of stylesheet when the sheet has a single child node', () => {
    const styleEl = render(`<style>body { color: red; }</style>`);
    styleEl.sheet?.insertRule('section { color: blue; }');
    expect(serializeNode(styleEl)).toMatchObject({
      rootId: undefined,
      attributes: {
        _cssText: 'section {color: blue;}body {color: red;}',
      },
      type: 2,
    });
  });

  it('should serialize all rules on stylesheets with mix of insertion type', () => {
    const styleEl = render(`<style>body { color: red; }</style>`);
    styleEl.sheet?.insertRule('section.lost { color: unseeable; }'); // browser throws this away after append
    styleEl.append(document.createTextNode('section { color: blue; }'));
    styleEl.sheet?.insertRule('section.working { color: pink; }');
    expect(serializeNode(styleEl)).toMatchObject({
      rootId: undefined,
      attributes: {
        _cssText:
          'section.working {color: pink;}body {color: red;}/* rr_split */section {color: blue;}',
      },
      type: 2,
    });
  });
});

describe('scrollTop/scrollLeft', () => {
  const render = (html: string): HTMLDivElement => {
    document.write(html);
    return document.querySelector('div')!;
  };

  it('should serialize scroll positions', () => {
    const el = render(`<div stylel='overflow: auto; width: 1px; height: 1px;'>
      Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat. Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.
    </div>`);
    el.scrollTop = 10;
    el.scrollLeft = 20;
    expect(serializeNode(el)).toMatchObject({
      attributes: {
        rr_scrollTop: 10,
        rr_scrollLeft: 20,
      },
    });
  });
});

describe('form', () => {
  const render = (html: string): HTMLTextAreaElement => {
    document.write(html);
    return document.querySelector('textarea')!;
  };

  it('should record textarea values once', () => {
    const el = render(`<textarea>Lorem ipsum</textarea>`);
    const sel = serializeNode(el) as elementNode;

    // we serialize according to where the DOM stores the value, not how
    // the HTML stores it (this is so that maskInputValue can work over
    // inputs/textareas/selects in a uniform way)
    expect(sel).toMatchObject({
      attributes: {
        value: 'Lorem ipsum',
      },
    });
    expect(sel?.childNodes).toEqual([]); // shouldn't be stored in childNodes while in transit
  });

  it('should not record the original value of a cleared field', () => {
    const form = document.createElement('form');
    form.innerHTML = `<input type="password" value="secret"><textarea>secret</textarea><input value="kept">`;
    form.querySelector('input')!.value = '';
    form.querySelector('textarea')!.value = '';

    expect((serializeNode(form) as elementNode).childNodes).toMatchObject([
      { attributes: { value: '' } },
      { attributes: {}, childNodes: [] },
      { attributes: { value: 'kept' } },
    ]);
  });
});

describe('jsdom snapshot', () => {
  const render = (html: string): Document => {
    document.write(html);
    return document;
  };

  it("doesn't rely on global browser objects", () => {
    // this test is incomplete in terms of coverage,
    // but the idea being that we are checking that all features use the
    // passed-in `doc` object rather than the global `document`
    // (which is only present in browsers)
    // in any case, supporting jsdom is not a primary goal

    const doc = render(`<!DOCTYPE html><p>Hello world</p><canvas></canvas>`);
    const sn = snapshot(doc, {
      // JSDOM Error: Not implemented: HTMLCanvasElement.prototype.toDataURL (without installing the canvas npm package)
      //recordCanvas: true,
    });
    expect(sn).toMatchObject({
      type: 0,
    });
  });

  it('closes first-frame slots when the full snapshot throws', () => {
    const doc = render(`<!DOCTYPE html><canvas></canvas>`);
    expect(() =>
      snapshot(doc, {
        maxCanvases: 5,
        onSerialize: () => {
          throw new Error('boom');
        },
      }),
    ).toThrow('boom');
    const sn = serializeNodeWithId(doc.createElement('canvas'), {
      doc,
      mirror: new Mirror(),
      blockClass: 'blockblock',
      blockSelector: null,
      hideSelector: null,
      maskTextClass: 'maskmask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      slimDOMOptions: {},
      recordCanvas: true,
      dataURLOptions: { maxDimension: 480 },
    });
    expect((sn as elementNode).attributes.rr_canvasStatus).toBe('limit');
  });
});

describe('isCanvasMasked', () => {
  const setup = () => {
    document.body.innerHTML = `<div class="list"><span></span><div id="second"></div></div><b class="label"></b><canvas id="sibling"></canvas><canvas id="plain"></canvas>`;
    const root = document
      .getElementById('second')!
      .attachShadow({ mode: 'open' });
    root.innerHTML =
      '<i class="label"></i><canvas id="shadowSibling"></canvas><div><canvas id="deep"></canvas></div>';
    return root;
  };

  it('matches the canvas or its real ancestors, across shadow roots', () => {
    const root = setup();
    const byId = (id: string) =>
      (document.getElementById(id) ?? root.getElementById(id))!;
    const masked = (id: string, selector: string | null) =>
      isCanvasMasked(byId(id), selector);
    expect(masked('plain', '#plain')).toBe(true);
    expect(masked('sibling', '.label + canvas')).toBe(true);
    expect(masked('plain', '.label + canvas')).toBe(false);
    expect(masked('shadowSibling', '.label + canvas')).toBe(true);
    expect(masked('deep', '.list > :nth-child(2)')).toBe(true);
    expect(masked('deep', '.list > :nth-child(1)')).toBe(false);
    expect(masked('deep', '.list div canvas')).toBe(false);
    expect(masked('plain', '.list')).toBe(false);
  });

  it('follows the slot a light canvas is rendered in', () => {
    document.body.innerHTML =
      '<div id="host"><canvas id="slotted"></canvas></div>';
    const host = document.getElementById('host')!;
    host.attachShadow({ mode: 'open' }).innerHTML =
      '<div class="mask"><slot></slot></div>';
    const canvas = document.getElementById('slotted')!;
    expect(isCanvasMasked(canvas, '.mask')).toBe(true);
    expect(isCanvasMasked(canvas, '.other')).toBe(false);
  });

  it('is off without a selector and fails closed on an invalid one', () => {
    setup();
    const canvas = document.getElementById('plain')!;
    expect(isCanvasMasked(canvas, null)).toBe(false);
    expect(isCanvasMasked(canvas, '')).toBe(false);
    expect(isCanvasMasked(canvas, '!')).toBe(true);
  });
});

describe('masked canvas', () => {
  const serialize = (id: string, canvasMaskSelector?: string) =>
    serializeNodeWithId(document.getElementById(id)!, {
      doc: document,
      mirror: new Mirror(),
      blockClass: 'blockblock',
      blockSelector: null,
      hideSelector: null,
      maskTextClass: 'maskmask',
      maskTextSelector: null,
      skipChild: false,
      inlineStylesheet: true,
      maskTextFn: undefined,
      maskInputFn: undefined,
      slimDOMOptions: {},
      canvasMaskSelector,
    }) as elementNode;

  const html = (id: string) =>
    `<canvas id="${id}" class="c" width="10" height="20" style="width: 5px;" hidden title="t" aria-label="a" data-x="d" rr_dataURL="x"><p>fallback</p></canvas>`;

  it('keeps only layout attributes and no children', () => {
    document.body.innerHTML = `<div id="wrap" class="mask" title="w">${html(
      'masked',
    )}</div>${html('plain')}`;
    const canvas = document.getElementById('masked')!;
    canvas.setAttributeNS('urn:x', 'style', 'ns');
    canvas.setAttributeNS('urn:x', 'Hidden', 'ns');
    expect(serialize('masked', '.mask')).toEqual(
      expect.objectContaining({
        attributes: {
          id: 'masked',
          class: 'c',
          width: '10',
          height: '20',
          style: 'width: 5px;',
          hidden: '',
          title: '',
          'aria-label': '',
          'data-x': '',
          rr_dataurl: '',
        },
        childNodes: [],
      }),
    );
    expect(serialize('wrap', '.mask').attributes.title).toBe('w');
    const plain = serialize('plain', '.mask');
    expect(plain.attributes).toMatchObject({ title: 't', 'data-x': 'd' });
    expect(plain.childNodes).toHaveLength(1);
  });

  it('is unchanged without a selector', () => {
    document.body.innerHTML = `<div class="mask">${html('masked')}</div>`;
    const sn = serialize('masked');
    expect(sn.attributes).toMatchObject({ title: 't', 'aria-label': 'a' });
    expect(sn.childNodes).toHaveLength(1);
  });
});
