import * as fs from 'fs';
import * as path from 'path';
import type * as puppeteer from 'puppeteer';
import { vi } from 'vitest';
import type { recordOptions } from '../../src/types';
import {
  listenerHandler,
  eventWithTime,
  EventType,
  IncrementalSource,
} from '@rrweb/types';
import { launchPuppeteer } from '../utils';

interface ISuite {
  code: string;
  browser: puppeteer.Browser;
  page: puppeteer.Page;
  events: eventWithTime[];
}

type Foreign = {
  stop: () => void;
  calls: () => number;
  wrapper: unknown;
};

interface IWindow extends Window {
  rrweb: {
    record: {
      (options: recordOptions<eventWithTime>): listenerHandler | undefined;
      checkStyleHooks: () => boolean;
      repairStyleHooks: () => boolean;
      takeFullSnapshot: (isCheckout?: boolean) => void;
      freezePage: () => void;
    };
    Replayer: new (events: eventWithTime[], config: { root: Element }) => {
      pause: (offset: number) => void;
      iframe: HTMLIFrameElement;
    };
  };
  emit: (e: eventWithTime) => undefined;
  CSSStyleSheet: typeof CSSStyleSheet;
  __foreign: (owner: object, key: string) => Foreign;
  __start: () => void;
  __stop: listenerHandler | undefined;
  __sheet: () => CSSStyleSheet;
  __alive: boolean;
}

const content = '<style id="s">.a{color:red}</style><div class="a">x</div>';

const setup = function (this: ISuite): ISuite {
  const ctx = {} as ISuite;

  beforeAll(async () => {
    ctx.browser = await launchPuppeteer();

    const bundlePath = path.resolve(__dirname, '../../dist/rrweb.umd.cjs');
    ctx.code = fs.readFileSync(bundlePath, 'utf8');
  });

  beforeEach(async () => {
    ctx.page = await ctx.browser.newPage();
    await ctx.page.goto('about:blank');
    await ctx.page.setContent(content);
    await ctx.page.evaluate(ctx.code);
    ctx.events = [];
    await ctx.page.exposeFunction('emit', (e: eventWithTime) => {
      if (e.type === EventType.DomContentLoaded || e.type === EventType.Load) {
        return;
      }
      ctx.events.push(e);
    });
    await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__foreign = (owner, key) => {
        const slot = owner as Record<string, (...args: unknown[]) => unknown>;
        const saved = slot[key];
        let calls = 0;
        const wrapper = new Proxy(saved, {
          apply(target, thisArg, args) {
            calls++;
            return Reflect.apply(target, thisArg, args);
          },
        });
        slot[key] = wrapper;
        return {
          stop() {
            slot[key] = saved;
          },
          calls: () => calls,
          wrapper,
        };
      };
      w.__start = () => {
        w.__stop = w.rrweb.record({ emit: w.emit });
      };
      w.__sheet = () =>
        (document.getElementById('s') as HTMLStyleElement)
          .sheet as CSSStyleSheet;
    });
  });

  afterEach(async () => {
    await ctx.page.close();
  });

  afterAll(async () => {
    await ctx.browser.close();
  });

  return ctx;
};

describe('style hook guard', function (this: ISuite) {
  vi.setConfig({ testTimeout: 100_000 });

  const ctx: ISuite = setup.call(this);

  type RuleData = {
    adds?: { rule: string; index?: number | number[] }[];
    removes?: { index: number | number[] }[];
    replaceSync?: string;
  };

  const ruleData = (): RuleData[] =>
    ctx.events
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.StyleSheetRule,
      )
      .map((e) => e.data as unknown as RuleData);

  it('detects and repairs a hook removed by a recorder that started first', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const other = w.__foreign(CSSStyleSheet.prototype, 'insertRule');
      w.__start();
      other.stop();
      const alive = w.rrweb.record.checkStyleHooks();
      w.__sheet().insertRule('.lost{color:blue}', 0);
      const repaired = w.rrweb.record.repairStyleHooks();
      const aliveAfter = w.rrweb.record.checkStyleHooks();
      w.__sheet().insertRule('.kept{color:green}', 0);
      return { alive, repaired, aliveAfter };
    });
    await ctx.page.waitForTimeout(50);
    expect(result).toEqual({ alive: false, repaired: true, aliveAfter: true });
    expect(ruleData().map((d) => d.adds?.[0].rule)).toEqual([
      '.kept{color:green}',
    ]);
  });

  it('reports alive and does not re-install when another wrapper sits on top', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      w.__foreign(CSSStyleSheet.prototype, 'insertRule');
      const alive = w.rrweb.record.checkStyleHooks();
      const repaired = w.rrweb.record.repairStyleHooks();
      w.__sheet().insertRule('.x{color:blue}', 0);
      return { alive, repaired };
    });
    await ctx.page.waitForTimeout(50);
    expect(result).toEqual({ alive: true, repaired: false });
    expect(ruleData()).toHaveLength(1);
  });

  it('leaves another recorder installed when ours stops underneath it', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      const other = w.__foreign(CSSStyleSheet.prototype, 'insertRule');
      w.__stop?.();
      w.__sheet().insertRule('.x{color:blue}', 0);
      return {
        stillOther: CSSStyleSheet.prototype.insertRule === other.wrapper,
        calls: other.calls(),
      };
    });
    await ctx.page.waitForTimeout(50);
    expect(result).toEqual({ stillOther: true, calls: 1 });
    expect(ruleData()).toHaveLength(0);
  });

  it('restores the native function when ours is the only wrapper', async () => {
    const same = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const native = CSSStyleSheet.prototype.insertRule;
      w.__start();
      w.__stop?.();
      return CSSStyleSheet.prototype.insertRule === native;
    });
    expect(same).toBe(true);
  });

  it('emits each rule once after a retired wrapper is written back into the chain', async () => {
    await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const native = CSSStyleSheet.prototype.insertRule;
      w.__start();
      const other = w.__foreign(CSSStyleSheet.prototype, 'insertRule');
      CSSStyleSheet.prototype.insertRule = native;
      w.rrweb.record.repairStyleHooks();
      other.stop();
      w.rrweb.record.repairStyleHooks();
      w.__sheet().insertRule('.once{color:blue}', 0);
    });
    await ctx.page.waitForTimeout(50);
    expect(ruleData()).toHaveLength(1);
  });

  it('covers deleteRule and replaceSync', async () => {
    await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const del = w.__foreign(CSSStyleSheet.prototype, 'deleteRule');
      const rep = w.__foreign(CSSStyleSheet.prototype, 'replaceSync');
      w.__start();
      del.stop();
      rep.stop();
      w.rrweb.record.repairStyleHooks();
      w.__sheet().deleteRule(0);
      const adopted = new CSSStyleSheet();
      document.adoptedStyleSheets = [adopted];
      adopted.replaceSync('.r{color:red}');
    });
    await ctx.page.waitForTimeout(50);
    const data = ruleData();
    expect(data.some((d) => d.removes && d.removes[0].index === 0)).toBe(true);
    expect(data.some((d) => d.replaceSync === '.r{color:red}')).toBe(true);
  });

  it('falls back to a detached style element when sheets cannot be constructed', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const Ctor = w.CSSStyleSheet;
      w.CSSStyleSheet = new Proxy(Ctor, {
        construct() {
          throw new TypeError('Illegal constructor');
        },
      });
      const other = w.__foreign(Ctor.prototype, 'insertRule');
      w.__start();
      other.stop();
      const alive = w.rrweb.record.checkStyleHooks();
      const repaired = w.rrweb.record.repairStyleHooks();
      return { alive, repaired };
    });
    expect(result).toEqual({ alive: false, repaired: true });
  });

  it('is safe to call when nothing is recording', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const before = [
        w.rrweb.record.checkStyleHooks(),
        w.rrweb.record.repairStyleHooks(),
      ];
      w.__start();
      w.__stop?.();
      const after = [
        w.rrweb.record.checkStyleHooks(),
        w.rrweb.record.repairStyleHooks(),
      ];
      return { before, after };
    });
    expect(result).toEqual({ before: [true, false], after: [true, false] });
  });

  it('repairs the inline style hooks', async () => {
    await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const other = w.__foreign(CSSStyleDeclaration.prototype, 'setProperty');
      w.__start();
      other.stop();
      w.rrweb.record.repairStyleHooks();
      (w.__sheet().cssRules[0] as CSSStyleRule).style.setProperty(
        'color',
        'green',
      );
    });
    await ctx.page.waitForTimeout(50);
    const declarations = ctx.events.filter(
      (e) =>
        e.type === EventType.IncrementalSnapshot &&
        e.data.source === IncrementalSource.StyleDeclaration,
    );
    expect(declarations).toHaveLength(1);
    expect(
      (declarations[0].data as { set?: { property: string } }).set?.property,
    ).toBe('color');
  });

  it('repairs a hook lost inside a same-origin iframe', async () => {
    await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const frame = document.createElement('iframe');
      frame.srcdoc = '<style id="f">.a{color:red}</style>';
      document.body.appendChild(frame);
      await new Promise((resolve) => (frame.onload = resolve));
      const win = frame.contentWindow as unknown as IWindow;
      const other = w.__foreign(win.CSSStyleSheet.prototype, 'insertRule');
      w.__start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      other.stop();
      w.__alive = w.rrweb.record.checkStyleHooks();
      w.rrweb.record.repairStyleHooks();
      (
        (win.document.getElementById('f') as HTMLStyleElement)
          .sheet as CSSStyleSheet
      ).insertRule('.in-frame{color:blue}', 0);
    });
    await ctx.page.waitForTimeout(50);
    expect(
      await ctx.page.evaluate(() => (window as unknown as IWindow).__alive),
    ).toBe(false);
    expect(ruleData().map((d) => d.adds?.[0].rule)).toEqual([
      '.in-frame{color:blue}',
    ]);
  });

  it('still throws to the page for an invalid rule after a repair', async () => {
    const threw = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const other = w.__foreign(CSSStyleSheet.prototype, 'insertRule');
      w.__start();
      other.stop();
      w.rrweb.record.repairStyleHooks();
      try {
        w.__sheet().insertRule('!!!', 0);
        return false;
      } catch (e) {
        return e instanceof DOMException;
      }
    });
    expect(threw).toBe(true);
  });

  it('keeps probe calls invisible', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      const sheets = document.styleSheets.length;
      const adopted = document.adoptedStyleSheets.length;
      for (let i = 0; i < 100; i++) w.rrweb.record.checkStyleHooks();
      return {
        sheets: document.styleSheets.length === sheets,
        adopted: document.adoptedStyleSheets.length === adopted,
      };
    });
    await ctx.page.waitForTimeout(50);
    expect(result).toEqual({ sheets: true, adopted: true });
    expect(
      ctx.events.filter((e) => e.type === EventType.IncrementalSnapshot),
    ).toHaveLength(0);
  });

  type SerializedNode = {
    attributes?: Record<string, unknown>;
    childNodes?: SerializedNode[];
  };

  const countPending = (events: eventWithTime[]) => {
    const lastFull = events
      .map((e) => e.type)
      .lastIndexOf(EventType.FullSnapshot);
    const countIn = (node: SerializedNode): number =>
      (node.attributes && node.attributes.id === 'pending' ? 1 : 0) +
      (node.childNodes || []).reduce((n, c) => n + countIn(c), 0);
    const snapshot = events[lastFull].data as unknown as {
      node: SerializedNode;
    };
    const laterAdds = events
      .slice(lastFull + 1)
      .filter(
        (e) =>
          e.type === EventType.IncrementalSnapshot &&
          e.data.source === IncrementalSource.Mutation,
      )
      .flatMap(
        (e) => (e.data as unknown as { adds: { node: SerializedNode }[] }).adds,
      )
      .filter(
        (a) => a.node.attributes && a.node.attributes.id === 'pending',
      ).length;
    return countIn(snapshot.node) + laterAdds;
  };

  const copiesInPlayer = (events: eventWithTime[]) =>
    ctx.page.evaluate((evs) => {
      const w = window as unknown as IWindow;
      const replayer = new w.rrweb.Replayer(evs, { root: document.body });
      replayer.pause(evs[evs.length - 1].timestamp - evs[0].timestamp + 100);
      return (replayer.iframe.contentDocument as Document).querySelectorAll(
        '#pending',
      ).length;
    }, events);

  it('records a DOM change that is pending at repair time exactly once', async () => {
    await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const other = w.__foreign(CSSStyleSheet.prototype, 'insertRule');
      w.__start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      other.stop();
      const el = document.createElement('p');
      el.id = 'pending';
      document.body.appendChild(el);
      if (w.rrweb.record.repairStyleHooks()) w.rrweb.record.takeFullSnapshot();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await ctx.page.waitForTimeout(50);
    expect(
      ctx.events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(2);
    expect(countPending(ctx.events)).toBe(1);
    expect(await copiesInPlayer(ctx.events)).toBe(1);
  });

  it('takes a full snapshot on a frozen page without duplicating a pending element', async () => {
    await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      w.__start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      w.rrweb.record.freezePage();
      const el = document.createElement('p');
      el.id = 'pending';
      document.body.appendChild(el);
      w.rrweb.record.takeFullSnapshot();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await ctx.page.waitForTimeout(50);
    expect(await copiesInPlayer(ctx.events)).toBe(1);
  });

  it('keeps the hook check cheap', async () => {
    const meanMicros = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      const runs = 2000;
      const t0 = performance.now();
      for (let i = 0; i < runs; i++) w.rrweb.record.checkStyleHooks();
      return ((performance.now() - t0) / runs) * 1000;
    });
    console.log(`checkStyleHooks mean: ${meanMicros.toFixed(1)} microseconds`);
    expect(meanMicros).toBeLessThan(1000);
  });

  it('records rule changes when the page has replaced window.Proxy', async () => {
    await ctx.page.evaluate(() => {
      (window as unknown as { Proxy: unknown }).Proxy = function (
        target: unknown,
      ) {
        return target;
      };
    });
    await ctx.page.evaluate(ctx.code);
    const alive = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      w.__sheet().insertRule('.p{color:blue}', 0);
      return w.rrweb.record.checkStyleHooks();
    });
    await ctx.page.waitForTimeout(50);
    expect(alive).toBe(true);
    expect(ruleData().map((d) => d.adds?.[0].rule)).toEqual(['.p{color:blue}']);
  });

  it('does not throw or keep repairing when the method cannot be replaced', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      const native = Object.getOwnPropertyDescriptor(
        Object.getPrototypeOf(new CSSStyleSheet()) as object,
        'deleteRule',
      )?.value as unknown;
      Object.defineProperty(CSSStyleSheet.prototype, 'insertRule', {
        value: native,
        writable: false,
        configurable: true,
      });
      w.rrweb.record.repairStyleHooks();
      const aliveAfter = w.rrweb.record.checkStyleHooks();
      const second = w.rrweb.record.repairStyleHooks();
      return { aliveAfter, second };
    });
    expect(result).toEqual({ aliveAfter: true, second: false });
  });

  it('repairs once and then stops when a fresh wrapper is still not reached', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      w.__start();
      const sink = CSSStyleSheet.prototype.deleteRule;
      Object.defineProperty(CSSStyleSheet.prototype, 'insertRule', {
        get() {
          return sink;
        },
        set() {
          return undefined;
        },
        configurable: true,
      });
      const first = w.rrweb.record.repairStyleHooks();
      const aliveAfter = w.rrweb.record.checkStyleHooks();
      const second = w.rrweb.record.repairStyleHooks();
      return { first, aliveAfter, second };
    });
    expect(result).toEqual({ first: true, aliveAfter: true, second: false });
  });

  it('drops the hooks of an iframe that has been removed', async () => {
    const result = await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const frame = document.createElement('iframe');
      frame.srcdoc = '<style id="f">.a{color:red}</style>';
      document.body.appendChild(frame);
      await new Promise((resolve) => (frame.onload = resolve));
      w.__start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const proto = (frame.contentWindow as unknown as IWindow).CSSStyleSheet
        .prototype;
      const wrapper = proto.insertRule;
      frame.remove();
      const alive = w.rrweb.record.checkStyleHooks();
      return { alive, released: proto.insertRule !== wrapper };
    });
    expect(result).toEqual({ alive: true, released: true });
  });

  it('takes one full snapshot when a checkout finds a pending DOM change', async () => {
    await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      w.__stop = w.rrweb.record({ emit: w.emit, checkoutEveryNth: 2 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      w.__sheet().insertRule('.one{color:blue}', 0);
      document.body.appendChild(document.createElement('p'));
      w.__sheet().insertRule('.two{color:blue}', 0);
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await ctx.page.waitForTimeout(50);
    expect(
      ctx.events.filter((e) => e.type === EventType.FullSnapshot),
    ).toHaveLength(2);
  });
});
