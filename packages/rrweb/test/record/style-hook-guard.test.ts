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
  __slots: () => [string, object, string][];
  __other: IWindow['rrweb'];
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
      w.__slots = () => [
        ['insertRule', CSSStyleSheet.prototype, 'insertRule'],
        ['deleteRule', CSSStyleSheet.prototype, 'deleteRule'],
        ['replace', CSSStyleSheet.prototype, 'replace'],
        ['replaceSync', CSSStyleSheet.prototype, 'replaceSync'],
        ['nested insertRule', CSSGroupingRule.prototype, 'insertRule'],
        ['nested deleteRule', CSSGroupingRule.prototype, 'deleteRule'],
        ['setProperty', CSSStyleDeclaration.prototype, 'setProperty'],
        ['removeProperty', CSSStyleDeclaration.prototype, 'removeProperty'],
      ];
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

  it('wraps the native method when a retired wrapper is written back before a restart', async () => {
    const targets = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const native = CSSStyleSheet.prototype.insertRule;
      w.__start();
      const wrapper = CSSStyleSheet.prototype.insertRule;
      w.__stop?.();
      CSSStyleSheet.prototype.insertRule = wrapper;
      w.__start();
      const seen: boolean[] = [];
      Object.defineProperty(native, 'apply', {
        value(this: typeof native, thisArg: unknown, args: unknown[]) {
          seen.push(this === native);
          return Reflect.apply(this, thisArg, args) as unknown;
        },
      });
      w.__sheet().insertRule('.x{color:blue}', 0);
      return seen;
    });
    expect(targets).toEqual([true]);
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

  const slotNames = [
    'insertRule',
    'deleteRule',
    'replace',
    'replaceSync',
    'nested insertRule',
    'nested deleteRule',
    'setProperty',
    'removeProperty',
  ];

  it.each(slotNames)('guards %s on its own', async (name) => {
    const result = await ctx.page.evaluate((slotName) => {
      const w = window as unknown as IWindow;
      const { record } = w.rrweb;
      const [, owner, key] = w.__slots().find(([n]) => n === slotName)!;
      const slot = owner as Record<string, unknown>;
      const native = slot[key];

      const first = w.__foreign(owner, key);
      w.__start();
      first.stop();
      const lost = record.checkStyleHooks();
      const repaired = record.repairStyleHooks();
      const back = record.checkStyleHooks();

      const top = w.__foreign(owner, key);
      const underTop = record.checkStyleHooks();
      const repairedUnderTop = record.repairStyleHooks();
      w.__stop?.();
      const topKept = slot[key] === top.wrapper;
      top.stop();

      slot[key] = native;
      w.__start();
      w.__stop?.();
      return {
        lost,
        repaired,
        back,
        underTop,
        repairedUnderTop,
        topKept,
        restored: slot[key] === native,
      };
    }, name);
    expect(result).toEqual({
      lost: false,
      repaired: true,
      back: true,
      underTop: true,
      repairedUnderTop: false,
      topKept: true,
      restored: true,
    });
  });

  it('puts the deprecated addRule and removeRule back, or leaves the one another script set', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const proto = CSSStyleSheet.prototype;
      const { addRule, removeRule } = proto;
      w.__start();
      const patched = proto.addRule !== addRule;
      w.__sheet().addRule('.legacy', 'color:blue');
      w.__sheet().removeRule();
      const theirs = () => -1;
      proto.removeRule = theirs as unknown as typeof removeRule;
      w.__stop?.();
      return {
        patched,
        addRule: proto.addRule === addRule,
        removeRule: proto.removeRule === (theirs as unknown),
      };
    });
    await ctx.page.waitForTimeout(50);
    expect(result).toEqual({ patched: true, addRule: true, removeRule: true });
    expect(ruleData()).toHaveLength(2);
  });

  it('keeps the name, length and source text of the native method', async () => {
    const same = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const describeSlots = () =>
        w.__slots().map(([, owner, key]) => {
          const fn = (owner as Record<string, () => void>)[key];
          return [fn.name, fn.length, /\[native code\]/.test(`${fn}`)];
        });
      const before = JSON.stringify(describeSlots());
      w.__start();
      return JSON.stringify(describeSlots()) === before;
    });
    expect(same).toBe(true);
  });

  it('does not call any method to check a hook that is still on top', async () => {
    const calls = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const below = w.__slots().map(([, o, key]) => w.__foreign(o, key));
      w.__start();
      const count = () => below.reduce((n, f) => n + f.calls(), 0);
      const before = count();
      for (let i = 0; i < 10; i++) w.rrweb.record.checkStyleHooks();
      return count() - before;
    });
    expect(calls).toBe(0);
  });

  it('gives a wrapper on top one valid call per check and stops the call at ours', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const proto = CSSStyleSheet.prototype;
      const below = w.__foreign(proto, 'deleteRule');
      w.__start();
      const ours = proto.deleteRule;
      const removed: string[] = [];
      proto.deleteRule = function (this: CSSStyleSheet, index: number) {
        removed.push(this.cssRules[index].cssText);
        return ours.call(this, index);
      };
      const alive = [1, 2, 3].map(() => w.rrweb.record.checkStyleHooks());
      return { alive, removed: removed.length, below: below.calls() };
    });
    expect(result).toEqual({ alive: [true, true, true], removed: 3, below: 0 });
  });

  it('does not reject or report an error when the lost method is replace', async () => {
    const errors = await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const seen: string[] = [];
      window.addEventListener('unhandledrejection', () => seen.push('reject'));
      window.addEventListener('error', () => seen.push('error'));
      const other = w.__foreign(CSSStyleSheet.prototype, 'replace');
      w.__start();
      other.stop();
      for (let i = 0; i < 3; i++) w.rrweb.record.checkStyleHooks();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return seen;
    });
    expect(errors).toEqual([]);
  });

  it('restores the native method after overlapping restarts with another recorder', async () => {
    const result = await ctx.page.evaluate(() => {
      const w = window as unknown as IWindow;
      const proto = CSSStyleSheet.prototype;
      const native = proto.insertRule;
      for (let i = 0; i < 5; i++) {
        w.__start();
        const other = w.__foreign(proto, 'insertRule');
        w.__stop?.();
        w.__start();
        other.stop();
        w.__stop?.();
      }
      return proto.insertRule === native;
    });
    expect(result).toBe(true);
  });

  it.each([
    ['first', 'second'],
    ['second', 'first'],
  ])(
    'with two rrweb copies, the %s one stopping leaves the %s one recording',
    async (stopping) => {
      await ctx.page.evaluate(() => {
        const w = window as unknown as IWindow;
        w.__other = w.rrweb;
      });
      await ctx.page.evaluate(ctx.code);
      const result = await ctx.page.evaluate((which) => {
        const w = window as unknown as IWindow;
        const native = CSSStyleSheet.prototype.insertRule;
        const count = { first: 0, second: 0 };
        const start = (copy: IWindow['rrweb'], name: 'first' | 'second') =>
          copy.record({
            emit: (e) => {
              const { source } = e.data as { source?: number };
              if (e.type === 3 && source === 8) count[name]++;
            },
          });
        const stop = {
          first: start(w.__other, 'first'),
          second: start(w.rrweb, 'second'),
        };
        w.__sheet().insertRule('.both{}', 0);
        stop[which as 'first' | 'second']?.();
        const alive = [w.__other, w.rrweb].map((c) =>
          c.record.checkStyleHooks(),
        );
        w.__sheet().insertRule('.one{}', 0);
        stop.first?.();
        stop.second?.();
        w.__sheet().insertRule('.none{}', 0);
        const left = CSSStyleSheet.prototype.insertRule !== native;
        return { count, alive, left };
      }, stopping);
      expect(result.alive).toEqual([true, true]);
      expect(result.count).toEqual(
        stopping === 'first'
          ? { first: 1, second: 2 }
          : { first: 2, second: 1 },
      );
      expect(result.left).toBe(stopping === 'first');
    },
  );

  it('records an iframe rule once after several full snapshots, and nothing after stop', async () => {
    const result = await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
      const frame = document.createElement('iframe');
      frame.srcdoc = '<style id="f">.a{color:red}</style>';
      document.body.appendChild(frame);
      await new Promise((resolve) => (frame.onload = resolve));
      const win = frame.contentWindow as unknown as IWindow;
      const proto = win.CSSStyleSheet.prototype;
      const native = proto.insertRule;
      const sheet = (win.document.getElementById('f') as HTMLStyleElement)
        .sheet as CSSStyleSheet;
      const other = w.__foreign(proto, 'insertRule');
      w.__start();
      await wait();
      for (let i = 0; i < 3; i++) {
        w.rrweb.record.takeFullSnapshot();
        await wait();
      }
      sheet.insertRule('.while-recording{}', 0);
      w.__stop?.();
      other.stop();
      const { checkStyleHooks, repairStyleHooks } = w.rrweb.record;
      const after = [checkStyleHooks(), repairStyleHooks()];
      sheet.insertRule('.after-stop{}', 0);
      return { after, restored: proto.insertRule === native };
    });
    await ctx.page.waitForTimeout(50);
    expect(result).toEqual({ after: [true, false], restored: true });
    expect(ruleData().map((d) => d.adds?.[0].rule)).toEqual([
      '.while-recording{}',
    ]);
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

  it('flags the snapshot as a checkout when the flush reaches the limit', async () => {
    const flags = await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const checkouts: (boolean | undefined)[] = [];
      w.rrweb.record({
        checkoutEveryNth: 1,
        emit: (e, isCheckout) => {
          if (e.type === 2) checkouts.push(isCheckout);
        },
      });
      await new Promise((resolve) => setTimeout(resolve, 50));
      document.body.appendChild(document.createElement('p'));
      w.rrweb.record.takeFullSnapshot();
      return checkouts;
    });
    expect(flags).toEqual([false, true]);
  });

  it.each(['plain', 'frozen', 'checkout'])(
    'emits nothing after stop is called from emit during the flush (%s)',
    async (mode) => {
      const result = await ctx.page.evaluate(async (flushMode) => {
        const w = window as unknown as IWindow;
        const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
        const native = Object.getOwnPropertyDescriptor(
          Element.prototype,
          'attachShadow',
        )?.value as unknown;
        const root = (document.querySelector('.a') as HTMLElement).attachShadow(
          { mode: 'open' },
        );
        root.innerHTML = '<i>shadow</i>';
        let armed = false;
        let stopped = false;
        const after: number[] = [];
        const stop = w.rrweb.record({
          checkoutEveryNth: flushMode === 'checkout' ? 1 : undefined,
          emit: (e) => {
            if (stopped) after.push(e.type);
            if (!armed || stopped) return;
            stopped = true;
            stop?.();
          },
        });
        await wait();
        if (flushMode === 'frozen') w.rrweb.record.freezePage();
        document.body.appendChild(document.createElement('p'));
        root.appendChild(document.createElement('p'));
        if (flushMode === 'frozen') await wait();
        armed = true;
        w.rrweb.record.takeFullSnapshot();
        await wait();
        const current = Object.getOwnPropertyDescriptor(
          Element.prototype,
          'attachShadow',
        )?.value as unknown;
        return { stopped, after, restored: current === native };
      }, mode);
      expect(result).toEqual({ stopped: true, after: [], restored: true });
    },
  );

  it('takes one full snapshot when emit restarts the recording during the flush', async () => {
    const types = await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
      const seen: number[] = [];
      let armed = false;
      const stop = w.rrweb.record({
        emit: () => {
          if (!armed) return;
          armed = false;
          stop?.();
          w.rrweb.record({ emit: (e) => seen.push(e.type) });
        },
      });
      await wait();
      document.body.appendChild(document.createElement('p'));
      armed = true;
      w.rrweb.record.takeFullSnapshot();
      await wait();
      return seen;
    });
    expect(types).toEqual([EventType.Meta, EventType.FullSnapshot]);
  });

  it('does not start recording when stop is called from the load event', async () => {
    const result = await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const attachShadow = () =>
        Object.getOwnPropertyDescriptor(Element.prototype, 'attachShadow')
          ?.value as unknown;
      const native = attachShadow();
      Object.defineProperty(document, 'readyState', {
        value: 'loading',
        configurable: true,
      });
      const seen: number[] = [];
      const stop = w.rrweb.record({
        emit: (e) => {
          seen.push(e.type);
          stop?.();
        },
      });
      window.dispatchEvent(new Event('load'));
      document.body.appendChild(document.createElement('p'));
      (document.querySelector('.a') as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 50));
      return { seen, restored: attachShadow() === native };
    });
    expect(result).toEqual({ seen: [EventType.Load], restored: true });
  });

  it.each([
    ['Meta', [EventType.Meta]],
    ['FullSnapshot', [EventType.Meta, EventType.FullSnapshot]],
  ])('emits nothing after stop is called from emit on %s', async (_, types) => {
    const result = await ctx.page.evaluate(async (stopOn) => {
      const w = window as unknown as IWindow;
      const wait = () => new Promise((resolve) => setTimeout(resolve, 50));
      const attachShadow = () =>
        Object.getOwnPropertyDescriptor(Element.prototype, 'attachShadow')
          ?.value as unknown;
      const native = attachShadow();
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('.a{color:blue}');
      document.adoptedStyleSheets = [sheet];
      const seen: number[] = [];
      let armed = false;
      const stop = w.rrweb.record({
        emit: (e) => {
          if (!armed) return;
          seen.push(e.type);
          if (e.type === stopOn) stop?.();
        },
      });
      await wait();
      armed = true;
      w.rrweb.record.takeFullSnapshot();
      document.body.appendChild(document.createElement('p'));
      (document.querySelector('.a') as HTMLElement).click();
      await wait();
      return { seen, restored: attachShadow() === native };
    }, types[types.length - 1]);
    expect(result).toEqual({ seen: types, restored: true });
  });

  it('records an element pending in a shadow root exactly once', async () => {
    await ctx.page.evaluate(async () => {
      const w = window as unknown as IWindow;
      const root = (document.querySelector('.a') as HTMLElement).attachShadow({
        mode: 'open',
      });
      root.innerHTML = '<i>shadow</i>';
      w.__start();
      await new Promise((resolve) => setTimeout(resolve, 50));
      const el = document.createElement('p');
      el.id = 'pending';
      root.appendChild(el);
      w.rrweb.record.takeFullSnapshot();
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    await ctx.page.waitForTimeout(50);
    expect(countPending(ctx.events)).toBe(1);
  });

  describe('when a pending change cannot be processed', () => {
    const cases: [string, boolean][] = [
      ['returns true', false],
      ['returns true', true],
      ['does not return true', false],
      ['does not return true', true],
      ['is missing', false],
      ['is missing', true],
    ];

    it.each(cases)(
      'takes the full snapshot if errorHandler %s (frozen page: %s)',
      async (handler, frozen) => {
        const result = await ctx.page.evaluate(
          async (handlerCase, freeze) => {
            const w = window as unknown as IWindow;
            const wait = () =>
              new Promise((resolve) => setTimeout(resolve, 50));
            const handled: string[] = [];
            const uncaught: string[] = [];
            window.addEventListener('error', (e) => {
              uncaught.push((e.error as Error).message);
              e.preventDefault();
            });
            const masked = document.createElement('p');
            masked.className = 'masked';
            masked.textContent = 'secret';
            document.body.appendChild(masked);
            let failing = false;
            const types: number[] = [];
            w.rrweb.record({
              emit: (e) => {
                types.push(e.type);
                w.emit(e);
              },
              maskTextSelector: '.masked',
              maskTextFn: (text) => {
                if (failing) {
                  failing = false;
                  throw new Error('mask failed');
                }
                return text;
              },
              ...(handlerCase === 'is missing'
                ? {}
                : {
                    errorHandler: (error: unknown) => {
                      handled.push((error as Error).message);
                      return handlerCase === 'returns true' ? true : undefined;
                    },
                  }),
            });
            await wait();
            if (freeze) w.rrweb.record.freezePage();
            const el = document.createElement('p');
            el.id = 'pending';
            document.body.appendChild(el);
            (masked.firstChild as Text).data = 'changed';
            failing = true;
            types.length = 0;
            let threw = false;
            try {
              w.rrweb.record.takeFullSnapshot();
            } catch {
              threw = true;
            }
            const emitted = [...types];
            await wait();
            return { threw, emitted, handled, uncaught };
          },
          handler,
          frozen,
        );
        await ctx.page.waitForTimeout(50);
        expect(result).toEqual({
          threw: false,
          emitted: [EventType.Meta, EventType.FullSnapshot],
          handled: handler === 'is missing' ? [] : ['mask failed'],
          uncaught: handler === 'returns true' ? [] : ['mask failed'],
        });
        expect(countPending(ctx.events)).toBe(1);
        expect(await copiesInPlayer(ctx.events)).toBe(1);
      },
    );
  });
});
