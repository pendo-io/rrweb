/**
 * Records adoptedStyleSheets changes in a real browser, replays the recording with the Replayer and checks the
 * colour the replayed element ends up with. Covers in-place changes to the adopted list (push, splice, ...),
 * removing every sheet, and seeking past an empty sheet that is filled in later.
 */
import * as fs from 'fs';
import * as path from 'path';
import { vi } from 'vitest';
import type * as puppeteer from 'puppeteer';
import { EventType, IncrementalSource, type eventWithTime } from '@rrweb/types';
import { launchPuppeteer } from '../utils';

const STYLED = 'rgb(10, 20, 30)';
const OTHER = 'rgb(40, 50, 60)';
const UNSTYLED = 'rgb(0, 0, 0)';

interface ScenarioResult {
  live: string;
  /** Colour after the replay ran in order from the start (no seek). */
  played: string;
  /** Colour at each requested offset, reached by seeking (pause(offset)) from a fresh Replayer. */
  seeks: Record<string, string>;
  /** Event offsets the scenario marked, relative to the first event. */
  marks: Record<string, number>;
  adoptedEvents: number;
  events: eventWithTime[];
  pageError: string | null;
}

/**
 * Runs `scenario` in the page while recording, then replays.
 * The scenario gets `{ sleep, mark, host, item }` and may return a probe source: a function `(doc) => Element`
 * that finds the element to check in a document (default: `.item` inside `#host`'s shadow root).
 * `seekTo` lists mark names (or 'end') to seek to in the replay; 'end>name' seeks one replayer to the end, then back.
 */
async function runScenario(
  page: puppeteer.Page,
  scenario: string,
  seekTo: string[] = ['end'],
): Promise<ScenarioResult> {
  return (await page.evaluate(
    async (scenarioSrc: string, seekNames: string[]) => {
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { rrweb } = window as any;
      document.body.innerHTML =
        '<div id="host"></div><span class="light item">light</span>';
      const host = document.getElementById('host')!;
      const events: eventWithTime[] = [];
      const markTimes: Record<string, number> = {};
      let pageError: string | null = null;
      const stop = rrweb.record({ emit: (e: eventWithTime) => events.push(e) });
      await sleep(10);
      const mark = (name: string) => {
        markTimes[name] = Date.now();
      };
      const defaultProbe = (doc: Document) =>
        doc.getElementById('host')!.shadowRoot!.querySelector('.item');
      let probe = defaultProbe;
      try {
        // eslint-disable-next-line @typescript-eslint/no-implied-eval
        const run = new Function(`return (${scenarioSrc})`)();
        const custom = await run({ sleep, mark, host });
        if (typeof custom === 'function') probe = custom;
      } catch (e) {
        pageError = String(e);
      }
      await sleep(30);
      const colour = (doc: Document) => {
        let el: Element | null = null;
        try {
          el = probe(doc);
        } catch {
          // the element's container is missing in this document
        }
        return el ? doc.defaultView!.getComputedStyle(el).color : 'missing';
      };
      const live = colour(document);
      stop();

      const start = events[0].timestamp;
      const end = events[events.length - 1].timestamp;
      const marks: Record<string, number> = {};
      for (const [k, t] of Object.entries(markTimes)) marks[k] = t - start;

      const newReplayer = () => {
        const root = document.createElement('div');
        document.body.appendChild(root);
        return new rrweb.Replayer(events, {
          root,
          showWarning: false,
          showDebug: false,
        });
      };

      // In order from the start, at normal speed.
      const inOrder = newReplayer();
      // Wait for the replayer to apply the last event rather than a fixed time, which is flaky on a busy machine.
      const finished = new Promise<void>((resolve) =>
        inOrder.on('finish', () => resolve()),
      );
      inOrder.play(0);
      await Promise.race([finished, sleep(end - start + 10_000)]);
      await sleep(20);
      const played = colour(inOrder.iframe.contentDocument);
      inOrder.pause();

      const seeks: Record<string, string> = {};
      for (const name of seekNames) {
        // 'a>b' seeks one replayer to a, then back to b.
        const r = newReplayer();
        for (const step of name.split('>')) {
          r.pause((step === 'end' ? end - start : marks[step]) + 1);
          await sleep(20);
        }
        seeks[name] = colour(r.iframe.contentDocument);
      }
      const adoptedEvents = events.filter(
        (e) => e.type === 3 && (e.data as { source: number }).source === 15,
      ).length;
      return { live, played, seeks, marks, adoptedEvents, events, pageError };
    },
    scenario,
    seekTo,
  )) as ScenarioResult;
}

describe('adoptedStyleSheets record and replay', () => {
  vi.setConfig({ testTimeout: 30_000 });
  let browser: puppeteer.Browser;
  let code: string;
  let page: puppeteer.Page;

  beforeAll(async () => {
    browser = await launchPuppeteer();
    code = fs.readFileSync(
      path.resolve(__dirname, '../../dist/rrweb.umd.cjs'),
      'utf8',
    );
  });

  beforeEach(async () => {
    page = await browser.newPage();
    await page.goto('about:blank');
    await page.evaluate(code);
  });

  afterEach(async () => {
    await page.close();
  });

  afterAll(async () => {
    await browser.close();
  });

  const shadow = `const sr = host.attachShadow({ mode: 'open' }); sr.innerHTML = '<span class="item">x</span>';`;
  const sheetOf = (name: string, colour: string) =>
    `const ${name} = new CSSStyleSheet(); ${name}.replaceSync('.item { color: ${colour}; }');`;

  describe('in-place changes to a shadow root list', () => {
    it('records a sheet pushed after the root was observed', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => { ${shadow} ${sheetOf(
          's',
          STYLED,
        )} await sleep(20); sr.adoptedStyleSheets.push(s); }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records splice, unshift and index assignment', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('a', OTHER)} ${sheetOf('b', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets.splice(0, 0, a);
          await sleep(10);
          sr.adoptedStyleSheets.unshift(b);
          await sleep(10);
          sr.adoptedStyleSheets[1] = b;
          await sleep(10);
          sr.adoptedStyleSheets.splice(0, 1);
        }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records a reorder in place so the later sheet wins', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('a', STYLED)} ${sheetOf('b', OTHER)}
          await sleep(20);
          sr.adoptedStyleSheets.push(a, b);
          await sleep(10);
          sr.adoptedStyleSheets.reverse();
        }`,
      );
      // Older Chromium (115) does not restyle after reordering the same sheets, live or in the replay, so check the
      // recorded order directly.
      const lists = r.events
        .filter(
          (e) =>
            e.type === EventType.IncrementalSnapshot &&
            e.data.source === IncrementalSource.AdoptedStyleSheet,
        )
        .map((e) => (e.data as { styleIds: number[] }).styleIds);
      expect(lists).toHaveLength(2);
      expect(lists[1]).toEqual([...lists[0]].reverse());
      // In-order playback shows what the browser showed live; a seek builds the final order fresh.
      expect(r.played).toBe(r.live);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('emits one event for several changes made in the same task', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('a', OTHER)} ${sheetOf('b', OTHER)} ${sheetOf(
          'c',
          STYLED,
        )}
          await sleep(20);
          sr.adoptedStyleSheets.push(a);
          sr.adoptedStyleSheets.push(b);
          sr.adoptedStyleSheets.push(c);
        }`,
      );
      expect(r.adoptedEvents).toBe(1);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records rules added to a pushed sheet in the same task', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets.push(s);
          s.replaceSync('.item { color: ${STYLED}; }');
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records nothing for a change that changes nothing', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          sr.adoptedStyleSheets = [s];
          await sleep(20);
          sr.adoptedStyleSheets.push(s);
          sr.adoptedStyleSheets.pop();
        }`,
      );
      expect(r.adoptedEvents).toBe(1);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records sheets pushed into a nested shadow root', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          const outer = host.attachShadow({ mode: 'open' });
          outer.innerHTML = '<div id="inner"></div>';
          const inner = outer.getElementById('inner').attachShadow({ mode: 'open' });
          inner.innerHTML = '<span class="item">x</span>';
          ${sheetOf('s', STYLED)}
          await sleep(20);
          inner.adoptedStyleSheets.push(s);
          return (doc) => doc.getElementById('host').shadowRoot.getElementById('inner').shadowRoot.querySelector('.item');
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records the same sheet pushed into two shadow roots', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const other = document.createElement('div');
          other.id = 'other';
          document.body.appendChild(other);
          const sr2 = other.attachShadow({ mode: 'open' });
          sr2.innerHTML = '<span class="item">y</span>';
          ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets.push(s);
          await sleep(10);
          sr2.adoptedStyleSheets.push(s);
          return (doc) => doc.getElementById('other').shadowRoot.querySelector('.item');
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });
  });

  describe('removing sheets', () => {
    it('records popping the last sheet', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host, mark }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          sr.adoptedStyleSheets = [s];
          await sleep(20);
          mark('styled');
          await sleep(10);
          sr.adoptedStyleSheets.pop();
        }`,
        ['styled', 'end'],
      );
      expect(r.live).toBe(UNSTYLED);
      expect(r.played).toBe(UNSTYLED);
      expect(r.seeks.styled).toBe(STYLED);
      expect(r.seeks.end).toBe(UNSTYLED);
    });

    it('records assigning an empty list', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          sr.adoptedStyleSheets = [];
        }`,
      );
      expect(r.live).toBe(UNSTYLED);
      expect(r.played).toBe(UNSTYLED);
      expect(r.seeks.end).toBe(UNSTYLED);
    });

    it('records setting the length to zero', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          sr.adoptedStyleSheets.length = 0;
        }`,
      );
      expect(r.live).toBe(UNSTYLED);
      expect(r.played).toBe(UNSTYLED);
      expect(r.seeks.end).toBe(UNSTYLED);
    });
  });

  describe('assigning the same list again', () => {
    // The replay rebuilds a re-inserted host without its adopted sheets, so the app's next assignment must be
    // recorded even though the list did not change.
    it('records the same list assigned again after the host is re-attached', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          host.remove();
          await sleep(10);
          document.body.appendChild(host);
          await sleep(10);
          sr.adoptedStyleSheets = [s];
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records the same list assigned again after the host is moved', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          const box = document.createElement('section');
          document.body.appendChild(box);
          box.appendChild(host);
          await sleep(10);
          sr.adoptedStyleSheets = [s];
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });
  });

  describe('document lists', () => {
    it('records a sheet pushed onto the document list', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep }) => {
          ${sheetOf('s', STYLED)}
          await sleep(20);
          document.adoptedStyleSheets.push(s);
          return (doc) => doc.querySelector('.light');
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('records a sheet pushed onto a same-origin iframe document list', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep }) => {
          const iframe = document.createElement('iframe');
          iframe.srcdoc = '<span class="item">i</span>';
          const loaded = new Promise((r) => iframe.addEventListener('load', r, { once: true }));
          document.body.appendChild(iframe);
          await loaded;
          await sleep(20);
          const s = new iframe.contentWindow.CSSStyleSheet();
          s.replaceSync('.item { color: ${STYLED}; }');
          iframe.contentDocument.adoptedStyleSheets.push(s);
          return (doc) => doc.querySelector('iframe').contentDocument.querySelector('.item');
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });
  });

  describe('seeking past sheet changes', () => {
    it('keeps rules added to an empty adopted sheet after a seek', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host, mark }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          mark('empty');
          await sleep(20);
          s.replaceSync('.item { color: ${STYLED}; }');
        }`,
        ['empty', 'end'],
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.empty).toBe(UNSTYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('applies successive rule changes in recorded order after a seek', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          s.replaceSync('.item { color: ${OTHER}; }');
          await sleep(10);
          s.insertRule('.item { color: ${STYLED}; }', 1);
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('keeps rule changes to a sheet that is later removed and re-adopted', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          s.replaceSync('.item { color: ${STYLED}; }');
          await sleep(10);
          sr.adoptedStyleSheets = [];
          await sleep(10);
          sr.adoptedStyleSheets = [s];
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });
  });

  describe('a sheet shared after its first host is removed', () => {
    // Host A adopts a sheet and is removed; the sheet is changed and host B adopts it. A seek rebuilds the page
    // without A, so the changes must still reach the sheet B ends up with.
    const hostB = `const b = document.createElement('div'); b.id = 'b'; document.body.appendChild(b);
      const srB = b.attachShadow({ mode: 'open' }); srB.innerHTML = '<span class="item">b</span>';`;
    const probeB = `(doc) => doc.getElementById('b').shadowRoot.querySelector('.item')`;

    it('keeps rules filled in before the first host is removed', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host, mark }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          s.replaceSync('.item { color: ${STYLED}; }');
          await sleep(10);
          host.remove();
          await sleep(10);
          mark('removed');
          await sleep(10);
          ${hostB}
          await sleep(20);
          srB.adoptedStyleSheets = [s];
          return ${probeB};
        }`,
        ['removed', 'end'],
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.removed).toBe('missing');
      expect(r.seeks.end).toBe(STYLED);
    });

    it('keeps rules changed after the first host is removed', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          s.replaceSync('.item { color: ${OTHER}; }');
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          host.remove();
          await sleep(10);
          s.insertRule('.item { color: ${STYLED}; }', 1);
          await sleep(10);
          s.deleteRule(0);
          await sleep(10);
          ${hostB}
          await sleep(20);
          srB.adoptedStyleSheets.push(s);
          return ${probeB};
        }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('keeps rules filled with async replace() before the first host is removed', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          await s.replace('.item { color: ${STYLED}; }');
          await sleep(10);
          host.remove();
          await sleep(10);
          ${hostB}
          await sleep(20);
          srB.adoptedStyleSheets = [s];
          return ${probeB};
        }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('keeps the sheet shared after seeking to the end and back', async () => {
      // Seeking to the end merges the stored rules into B's adoption; that must not be written into the recorded
      // event, or the next seek gives B a sheet of its own and A misses later edits.
      const r = await runScenario(
        page,
        `async ({ sleep, host, mark }) => {
          ${shadow}
          ${hostB}
          const s = new CSSStyleSheet();
          s.replaceSync('.item { color: ${OTHER}; }');
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          srB.adoptedStyleSheets = [s];
          await sleep(10);
          s.replaceSync('.item { color: ${STYLED}; }');
          await sleep(10);
          mark('edited');
          await sleep(10);
          host.remove();
        }`,
        ['edited', 'end>edited'],
      );
      expect(r.pageError).toBeNull();
      expect(r.seeks.edited).toBe(STYLED);
      expect(r.seeks['end>edited']).toBe(STYLED);
    });

    it('keeps rules for hosts inside a same-origin iframe document', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep }) => {
          const iframe = document.createElement('iframe');
          iframe.srcdoc = '<div id="a"></div>';
          const loaded = new Promise((r) => iframe.addEventListener('load', r, { once: true }));
          document.body.appendChild(iframe);
          await loaded;
          const d = iframe.contentDocument;
          const a = d.getElementById('a');
          const srA = a.attachShadow({ mode: 'open' }); srA.innerHTML = '<span class="item">a</span>';
          await sleep(20);
          const s = new iframe.contentWindow.CSSStyleSheet();
          srA.adoptedStyleSheets = [s];
          await sleep(10);
          s.replaceSync('.item { color: ${STYLED}; }');
          await sleep(10);
          a.remove();
          await sleep(10);
          const b = d.createElement('div'); b.id = 'b'; d.body.appendChild(b);
          const srB = b.attachShadow({ mode: 'open' }); srB.innerHTML = '<span class="item">b</span>';
          await sleep(20);
          srB.adoptedStyleSheets = [s];
          return (doc) => doc.querySelector('iframe').contentDocument.getElementById('b').shadowRoot.querySelector('.item');
        }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(STYLED);
      expect(r.played).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
    });

    it('replays a removed host whose sheet is never adopted again', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow}
          const s = new CSSStyleSheet();
          await sleep(20);
          sr.adoptedStyleSheets = [s];
          await sleep(10);
          host.remove();
          await sleep(10);
          s.replaceSync('.item { color: ${STYLED}; }');
          return (doc) => doc.querySelector('.light');
        }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.played).toBe(r.live);
      expect(r.seeks.end).toBe(r.live);
    });
  });

  describe('the patched list behaves like the native one', () => {
    it('keeps identity, array checks and native type errors', async () => {
      const checks = await page.evaluate(async () => {
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { rrweb } = window as any;
        document.body.innerHTML = '<div id="host"></div>';
        const sr = document
          .getElementById('host')!
          .attachShadow({ mode: 'open' });
        const events: eventWithTime[] = [];
        const stop = rrweb.record({
          emit: (e: eventWithTime) => events.push(e),
        });
        await sleep(20);
        const s = new CSSStyleSheet();
        const list = sr.adoptedStyleSheets;
        list.push(s);
        let typeError = '';
        try {
          (sr.adoptedStyleSheets as unknown[]).push({});
        } catch (e) {
          typeError = (e as Error).name;
        }
        sr.adoptedStyleSheets = sr.adoptedStyleSheets; // assigning the list to itself
        const result = {
          sameObject: sr.adoptedStyleSheets === sr.adoptedStyleSheets,
          isArray: Array.isArray(sr.adoptedStyleSheets),
          length: sr.adoptedStyleSheets.length,
          includes: sr.adoptedStyleSheets.includes(s),
          spread: [...sr.adoptedStyleSheets].length,
          typeError,
          stillRecording: true,
        };
        await sleep(10);
        const before = events.length;
        sr.adoptedStyleSheets.push(new CSSStyleSheet());
        await sleep(10);
        result.stillRecording = events.length > before;
        stop();
        return result;
      });
      expect(checks).toEqual({
        sameObject: true,
        isArray: true,
        length: 1,
        includes: true,
        spread: 1,
        typeError: 'TypeError',
        stillRecording: true,
      });
    });

    it('restores the native list and stops recording changes once stopped', async () => {
      const after = await page.evaluate(async () => {
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const { rrweb } = window as any;
        document.body.innerHTML = '<div id="host"></div>';
        const sr = document
          .getElementById('host')!
          .attachShadow({ mode: 'open' });
        const events: eventWithTime[] = [];
        const stop = rrweb.record({
          emit: (e: eventWithTime) => events.push(e),
        });
        await sleep(20);
        sr.adoptedStyleSheets.push(new CSSStyleSheet()); // queued, then stopped before it is emitted
        stop();
        const count = events.length;
        await sleep(10);
        sr.adoptedStyleSheets.push(new CSSStyleSheet());
        document.adoptedStyleSheets.push(new CSSStyleSheet());
        await sleep(10);
        return {
          ownProperty:
            Object.getOwnPropertyDescriptor(sr, 'adoptedStyleSheets') ===
            undefined,
          documentOwnProperty:
            Object.getOwnPropertyDescriptor(document, 'adoptedStyleSheets') ===
            undefined,
          newEvents: events.length - count,
        };
      });
      expect(after).toEqual({
        ownProperty: true,
        documentOwnProperty: true,
        newEvents: 0,
      });
    });

    it('does not throw when the host leaves the page before the change is emitted', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets.push(s);
          host.remove();
          return (doc) => doc.querySelector('.light');
        }`,
      );
      expect(r.pageError).toBeNull();
      expect(r.live).toBe(UNSTYLED);
    });

    it('captures pushed sheets in a checkout full snapshot', async () => {
      const r = await runScenario(
        page,
        `async ({ sleep, host }) => {
          ${shadow} ${sheetOf('s', STYLED)}
          await sleep(20);
          sr.adoptedStyleSheets.push(s);
          await sleep(10);
          window.rrweb.record.takeFullSnapshot(true);
          await sleep(10);
          sr.adoptedStyleSheets.push(new CSSStyleSheet());
        }`,
      );
      expect(r.live).toBe(STYLED);
      expect(r.seeks.end).toBe(STYLED);
      const lastFull = r.events
        .map((e) => e.type)
        .lastIndexOf(EventType.FullSnapshot);
      expect(
        r.events
          .slice(lastFull)
          .some(
            (e) =>
              e.type === EventType.IncrementalSnapshot &&
              e.data.source === IncrementalSource.AdoptedStyleSheet,
          ),
      ).toBe(true);
    });
  });
});
