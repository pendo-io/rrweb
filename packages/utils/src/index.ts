type PrototypeOwner =
  | Node
  | ShadowRoot
  | MutationObserver
  | Element
  | EventTarget;
type TypeofPrototypeOwner =
  | typeof Node
  | typeof ShadowRoot
  | typeof MutationObserver
  | typeof Element
  | typeof EventTarget;

type BasePrototypeCache = {
  Node: typeof Node.prototype;
  ShadowRoot: typeof ShadowRoot.prototype;
  MutationObserver: typeof MutationObserver.prototype;
  Element: typeof Element.prototype;
  EventTarget: typeof EventTarget.prototype;
};

const testableAccessors = {
  Node: [
    'childNodes',
    'parentNode',
    'parentElement',
    'textContent',
    'ownerDocument',
    'firstChild',
    'lastChild',
    'nextSibling',
    'previousSibling',
  ] as const,
  ShadowRoot: ['host', 'styleSheets'] as const,
  Element: ['shadowRoot', 'assignedSlot'] as const,
  MutationObserver: [] as const,
  EventTarget: [] as const,
} as const;

const testableMethods = {
  Node: ['contains', 'getRootNode'] as const,
  ShadowRoot: [] as const,
  Element: ['querySelector', 'querySelectorAll'],
  MutationObserver: ['constructor'],
  EventTarget: ['addEventListener', 'removeEventListener'],
} as const;

const untaintedBasePrototype: Partial<BasePrototypeCache> = {};
// A failed iframe lookup is kept for the session, across stop() / record().
const taintedBasePrototype: Partial<BasePrototypeCache> = {};
const untaintedBaseIframeCleanup: Partial<
  Record<keyof BasePrototypeCache, () => void>
> = {};

type WindowWithZone = typeof globalThis & {
  Zone?: {
    __symbol__?: (key: string) => string;
  };
};

const fnToString = Function.prototype.call.bind(
  // eslint-disable-next-line @typescript-eslint/unbound-method
  Function.prototype.toString,
) as (fn: unknown) => string;
const apply = Reflect.apply;

function isNative(fn: unknown, name: PropertyKey, probe?: object): boolean {
  try {
    const text = fnToString(fn);
    const n = name as string;
    if (
      text !== `function ${n}() { [native code] }` &&
      text !== `function get ${n}() { [native code] }` &&
      text !== `function ${n}() {\n    [native code]\n}`
    )
      return false;
    if (probe) apply(fn as () => unknown, probe, []);
    return true;
  } catch {
    return false;
  }
}

function probeFor(key: keyof BasePrototypeCache): object | undefined {
  try {
    const el = document.createElement('div');
    return key === 'ShadowRoot' ? el.attachShadow({ mode: 'open' }) : el;
  } catch {
    return undefined;
  }
}

function zoneOriginal(key: string, method: string): unknown {
  const zoneSymbol = (globalThis as WindowWithZone)?.Zone?.__symbol__?.(method);
  if (!zoneSymbol) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const classProto = (globalThis as Record<string, any>)[key]?.prototype as
    | Record<string, unknown>
    | undefined;
  const original =
    (globalThis as Record<string, unknown>)[zoneSymbol] ??
    classProto?.[zoneSymbol];
  return isNative(original, method) ? original : undefined;
}

type WindowWithUnpatchedSymbols = typeof globalThis &
  Record<string, TypeofPrototypeOwner>;

/*
Angular zone patches many things and can pass the untainted checks below, causing performance issues
Angular zone, puts the unpatched originals on the window, and the names for hose on the zone object.
So, we get the unpatched versions from the window object if they exist.
You can rename Zone, but this is a good enough proxy to avoid going to an iframe to get the untainted versions.
see: https://github.com/angular/angular/issues/26948
*/
function angularZoneUnpatchedAlternative(key: keyof BasePrototypeCache) {
  const angularUnpatchedVersionSymbol = (
    globalThis as WindowWithZone
  )?.Zone?.__symbol__?.(key);
  if (
    angularUnpatchedVersionSymbol &&
    (globalThis as WindowWithUnpatchedSymbols)[angularUnpatchedVersionSymbol]
  ) {
    return (globalThis as WindowWithUnpatchedSymbols)[
      angularUnpatchedVersionSymbol
    ];
  } else {
    return undefined;
  }
}

export function getUntaintedPrototype<T extends keyof BasePrototypeCache>(
  key: T,
): BasePrototypeCache[T] {
  if (untaintedBasePrototype[key])
    return untaintedBasePrototype[key] as BasePrototypeCache[T];
  if (taintedBasePrototype[key])
    return taintedBasePrototype[key] as BasePrototypeCache[T];

  const candidate =
    angularZoneUnpatchedAlternative(key) ||
    (globalThis[key] as TypeofPrototypeOwner);
  const defaultPrototype = candidate.prototype as BasePrototypeCache[T];

  // use list of testable accessors to check if the prototype is tainted
  const accessorNames =
    key in testableAccessors ? testableAccessors[key] : undefined;
  const probe = accessorNames?.length ? probeFor(key) : undefined;
  const isUntaintedAccessors = Boolean(
    accessorNames &&
      // @ts-expect-error 2345
      accessorNames.every((accessor: keyof typeof defaultPrototype) =>
        isNative(
          // eslint-disable-next-line @typescript-eslint/unbound-method
          Object.getOwnPropertyDescriptor(defaultPrototype, accessor)?.get,
          accessor,
          probe,
        ),
      ),
  );

  const methodNames = key in testableMethods ? testableMethods[key] : undefined;
  const isUntaintedMethods = Boolean(
    methodNames &&
      methodNames.every(
        // @ts-expect-error 2345
        (method: keyof typeof defaultPrototype) =>
          isNative(
            defaultPrototype[method],
            method === 'constructor' ? key : method,
          ),
      ),
  );

  if (isUntaintedAccessors && isUntaintedMethods) {
    for (const accessor of accessorNames as readonly string[])
      (untaintedAccessorCache[key] ||= {})[accessor] = (
        Object.getOwnPropertyDescriptor(defaultPrototype, accessor) as {
          get: (this: PrototypeOwner) => unknown;
        }
      ).get;
    for (const method of methodNames as readonly string[])
      untaintedMethodCache[`${key}.${method}`] = (zoneOriginal(key, method) ||
        (defaultPrototype as unknown as Record<string, unknown>)[
          method
        ]) as BaseMethod<T>;
    untaintedBasePrototype[key] = candidate.prototype as BasePrototypeCache[T];
    return candidate.prototype as BasePrototypeCache[T];
  }

  if (!document.body) return defaultPrototype;
  let iframeEl: HTMLIFrameElement | undefined;
  try {
    iframeEl = document.createElement('iframe');
    iframeEl.style.display = 'none';
    document.body.appendChild(iframeEl);
    const win = iframeEl.contentWindow;
    if (!win) return (taintedBasePrototype[key] = defaultPrototype);

    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-explicit-any
    const untaintedObject = (win as any)[key]
      .prototype as BasePrototypeCache[T];

    if (!untaintedObject) return (taintedBasePrototype[key] = defaultPrototype);

    // WebKit/Safari: WebKit tears down an iframe's ScriptExecutionContext when it is
    // detached from the DOM. MutationObserver.deliver() silently drops callbacks when
    // m_callback->scriptExecutionContext() returns null (webkit.org/b/179224).
    // Keep the iframe attached so its context stays live, and expose a cleanup fn.
    const ua = navigator.userAgent;
    if (ua.includes('Safari') && !ua.includes('Chrome')) {
      // rr-block prevents rrweb from serializing this iframe in subsequent snapshots
      iframeEl.classList.add('rr-block');
      iframeEl.setAttribute('__rrwebUntaintedMutationObserver', '');
      untaintedBaseIframeCleanup[key] = () => iframeEl?.remove();
    }

    return (untaintedBasePrototype[key] = untaintedObject);
  } catch {
    return (taintedBasePrototype[key] = defaultPrototype);
  } finally {
    if (!untaintedBaseIframeCleanup[key]) iframeEl?.remove();
  }
}

export function isUntainted(key: keyof BasePrototypeCache): boolean {
  getUntaintedPrototype(key);
  return Boolean(untaintedBasePrototype[key]);
}

const untaintedAccessorCache: Record<
  string,
  Record<string, (this: PrototypeOwner, ...args: unknown[]) => unknown>
> = {};

export function getUntaintedAccessor<
  K extends keyof BasePrototypeCache,
  T extends keyof BasePrototypeCache[K],
>(
  key: K,
  instance: BasePrototypeCache[K],
  accessor: T,
): BasePrototypeCache[K][T] {
  const cached = untaintedAccessorCache[key]?.[accessor as string];
  if (cached) return cached.call(instance) as BasePrototypeCache[K][T];

  const untaintedPrototype = getUntaintedPrototype(key);
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const untaintedAccessor = Object.getOwnPropertyDescriptor(
    untaintedPrototype,
    accessor,
  )?.get;

  if (!untaintedAccessor) return instance[accessor];

  if (untaintedBasePrototype[key])
    (untaintedAccessorCache[key] ||= {})[accessor as string] =
      untaintedAccessor;

  return untaintedAccessor.call(instance) as BasePrototypeCache[K][T];
}

type BaseMethod<K extends keyof BasePrototypeCache> = (
  this: BasePrototypeCache[K],
  ...args: unknown[]
) => unknown;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const untaintedMethodCache: Record<string, BaseMethod<any>> = {};
export function getUntaintedMethod<
  K extends keyof BasePrototypeCache,
  T extends keyof BasePrototypeCache[K],
>(
  key: K,
  instance: BasePrototypeCache[K],
  method: T,
): BasePrototypeCache[K][T] {
  const cacheKey = `${key}.${String(method)}`;
  if (untaintedMethodCache[cacheKey])
    return untaintedMethodCache[cacheKey].bind(
      instance,
    ) as BasePrototypeCache[K][T];

  // zone.js spoofs patched functions' toString() to include "[native code]", so the
  // prototype-based [native code] check in getUntaintedPrototype can't be trusted.
  // zone.js stores the originals under Zone.__symbol__(methodName):
  //   - global methods (e.g. setTimeout): on globalThis directly
  //   - prototype methods (e.g. addEventListener): on the class prototype,
  //     i.e. globalThis[key].prototype[Zone.__symbol__(method)]
  const nativeFromZone = zoneOriginal(key, String(method));
  if (nativeFromZone) {
    untaintedMethodCache[cacheKey] = nativeFromZone as BaseMethod<K>;
    return (nativeFromZone as BaseMethod<K>).bind(
      instance,
    ) as BasePrototypeCache[K][T];
  }

  const untaintedPrototype = getUntaintedPrototype(key);
  const untaintedMethod = untaintedPrototype[method];

  if (typeof untaintedMethod !== 'function') return instance[method];

  if (untaintedBasePrototype[key])
    untaintedMethodCache[cacheKey] = untaintedMethod as BaseMethod<K>;

  return untaintedMethod.bind(instance) as BasePrototypeCache[K][T];
}

export function ownerDocument(n: Node): Document | null {
  return getUntaintedAccessor('Node', n, 'ownerDocument');
}

export function childNodes(n: Node): NodeListOf<Node> {
  return getUntaintedAccessor('Node', n, 'childNodes');
}

export function parentNode(n: Node): ParentNode | null {
  return getUntaintedAccessor('Node', n, 'parentNode');
}

export function parentElement(n: Node): HTMLElement | null {
  return getUntaintedAccessor('Node', n, 'parentElement');
}

export function textContent(n: Node): string | null {
  return getUntaintedAccessor('Node', n, 'textContent');
}

export function firstChild(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'firstChild');
}

export function lastChild(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'lastChild');
}

export function nextSibling(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'nextSibling');
}

export function previousSibling(n: Node): ChildNode | null {
  return getUntaintedAccessor('Node', n, 'previousSibling');
}

export function contains(n: Node, other: Node): boolean {
  return getUntaintedMethod('Node', n, 'contains')(other);
}

export function getRootNode(n: Node): Node {
  return getUntaintedMethod('Node', n, 'getRootNode')();
}

export function host(n: ShadowRoot): Element | null {
  if (!n) return null;
  try {
    return getUntaintedAccessor('ShadowRoot', n, 'host');
  } catch {
    return null;
  }
}

export function styleSheets(n: ShadowRoot): StyleSheetList {
  return n.styleSheets;
}

export function shadowRoot(n: Node): ShadowRoot | null {
  if (!n || !('shadowRoot' in n || n.nodeType === n.ELEMENT_NODE)) return null;
  try {
    return getUntaintedAccessor('Element', n as Element, 'shadowRoot');
  } catch {
    return null;
  }
}

export function assignedSlot(n: Element): HTMLSlotElement | null {
  return getUntaintedAccessor('Element', n, 'assignedSlot');
}

export function querySelector(n: Element, selectors: string): Element | null {
  return getUntaintedMethod('Element', n, 'querySelector')(selectors);
}

export function querySelectorAll(
  n: Element,
  selectors: string,
): NodeListOf<Element> {
  return getUntaintedMethod('Element', n, 'querySelectorAll')(selectors);
}

export function addEventListener(
  n: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | AddEventListenerOptions,
): void {
  getUntaintedMethod('EventTarget', n, 'addEventListener')(
    type,
    listener,
    options,
  );
}

export function removeEventListener(
  n: EventTarget,
  type: string,
  listener: EventListenerOrEventListenerObject | null,
  options?: boolean | EventListenerOptions,
): void {
  getUntaintedMethod('EventTarget', n, 'removeEventListener')(
    type,
    listener,
    options,
  );
}

export function mutationObserverCtor(): [
  (typeof MutationObserver)['prototype']['constructor'],
  () => void,
] {
  return [
    getUntaintedPrototype('MutationObserver').constructor,
    untaintedBaseIframeCleanup['MutationObserver'] ??
      (() => {
        /* no-op; a cleanup function is only needed in Safari browsers */
      }),
  ];
}

// Some libraries (i.e. jsPDF v1.1.135) override window.Proxy with their own implementation
// Try to pull a clean implementation from a newly created iframe
export function getUntaintedProxy(): ProxyConstructor {
  let Proxy = window.Proxy;
  try {
    if (
      typeof window.Proxy !== 'function' ||
      !window.Proxy?.toString().includes('[native code]')
    ) {
      const cleanFrame = document.createElement('iframe');
      cleanFrame.style.display = 'none';
      document.documentElement.appendChild(cleanFrame);
      Proxy =
        (cleanFrame.contentWindow as Window & { Proxy: typeof Proxy })?.Proxy ||
        window.Proxy;
      document.documentElement.removeChild(cleanFrame);
    }
  } catch (err) {
    console.debug('Unable to get untainted Proxy from iframe', err);
  }
  return Proxy;
}
// guard against old third party libraries which redefine Date.now
let nowTimestamp = Date.now;

if (!(/*@__PURE__*/ /[1-9][0-9]{12}/.test(Date.now().toString()))) {
  // they have already redefined it! use a fallback
  nowTimestamp = () => new Date().getTime();
}
export { nowTimestamp };

// copy from https://github.com/getsentry/sentry-javascript/blob/b2109071975af8bf0316d3b5b38f519bdaf5dc15/packages/utils/src/object.ts
export function patch(
  source: { [key: string]: any },
  name: string,
  replacement: (...args: unknown[]) => unknown,
): () => void {
  try {
    if (!(name in source)) {
      return () => {
        //
      };
    }

    const original = source[name] as () => unknown;
    const wrapped = replacement(original);

    // Make sure it's a function first, as we need to attach an empty prototype for `defineProperties` to work
    // otherwise it'll throw "TypeError: Object.defineProperties called on non-object"
    if (typeof wrapped === 'function') {
      // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
      wrapped.prototype = wrapped.prototype || {};
      Object.defineProperties(wrapped, {
        __rrweb_original__: {
          enumerable: false,
          value: original,
        },
      });
    }

    source[name] = wrapped;

    return () => {
      source[name] = original;
    };
  } catch {
    return () => {
      //
    };
    // This can throw if multiple fill happens on a global object like XMLHttpRequest
    // Fixes https://github.com/getsentry/sentry-javascript/issues/2043
  }
}

export default {
  ownerDocument,
  childNodes,
  parentNode,
  parentElement,
  textContent,
  firstChild,
  lastChild,
  nextSibling,
  previousSibling,
  contains,
  getRootNode,
  host,
  styleSheets,
  shadowRoot,
  assignedSlot,
  querySelector,
  querySelectorAll,
  addEventListener,
  removeEventListener,
  nowTimestamp,
  mutationObserverCtor,
  patch,
  isUntainted,
};
