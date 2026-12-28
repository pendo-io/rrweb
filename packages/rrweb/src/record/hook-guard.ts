import { getUntaintedProxy } from '@rrweb/utils';

type AnyMethod = (...args: never[]) => unknown;
type ApplyHandler<F extends AnyMethod> = NonNullable<ProxyHandler<F>['apply']>;

export type HookProbe = { target: object; args: unknown[]; result?: unknown };

export type GuardedHook = {
  isStale(): boolean;
  check(): boolean;
  repair(): boolean;
  dispose(): void;
};

type Installed<F extends AnyMethod> = {
  original: F;
  wrapper: F;
  handler?: ApplyHandler<F>;
  probe?: HookProbe;
  reached: boolean;
};

const Proxy = getUntaintedProxy();

const registry = new Map<object, Map<string, GuardedHook>>();

const retired = new WeakMap<object, AnyMethod>();

function unwrapRetired<F extends AnyMethod>(method: F): F {
  let current = method;
  while (retired.has(current)) current = retired.get(current) as F;
  return current;
}

function wrap<F extends AnyMethod>(
  original: F,
  handler: ApplyHandler<F>,
): Installed<F> {
  const installed: Installed<F> = {
    original,
    wrapper: original,
    handler,
    reached: false,
  };
  installed.wrapper = new Proxy(original, {
    apply(target, thisArg: unknown, args: unknown[]) {
      const { probe, handler } = installed;
      if (probe && thisArg === probe.target) {
        installed.reached = true;
        return probe.result;
      }
      return handler
        ? (handler(target, thisArg, args) as unknown)
        : target.apply(thisArg, args as never[]);
    },
  });
  return installed;
}

function retire<F extends AnyMethod>(installed: Installed<F>) {
  installed.handler = undefined;
  retired.set(installed.wrapper, installed.original);
}

function liveHooks(): GuardedHook[] {
  const live: GuardedHook[] = [];
  registry.forEach((hooks) =>
    hooks.forEach((hook) => {
      let stale = true;
      try {
        stale = hook.isStale();
      } catch {
        stale = true;
      }
      if (stale) hook.dispose();
      else live.push(hook);
    }),
  );
  return live;
}

export function guardMethod<F extends AnyMethod>(
  owner: object,
  key: string,
  handler: ApplyHandler<F>,
  isStale: () => boolean,
  createProbe?: () => HookProbe,
): GuardedHook {
  const slot = owner as Record<string, F>;

  registry.get(owner)?.get(key)?.dispose();

  const install = () => {
    const installed = wrap(unwrapRetired(slot[key]), handler);
    slot[key] = installed.wrapper;
    return installed;
  };

  let current = install();
  let probe: HookProbe | undefined;
  let gaveUp = false;

  const hook: GuardedHook = {
    isStale,
    check() {
      if (!createProbe || gaveUp) return true;
      const top = slot[key];
      if (top === current.wrapper) return true;
      try {
        probe = probe || createProbe();
      } catch {
        return true;
      }
      current.reached = false;
      current.probe = probe;
      try {
        top.apply(probe.target, probe.args as never[]);
      } catch {
        current.probe = undefined;
      }
      current.probe = undefined;
      if (!current.reached) probe = undefined;
      return current.reached;
    },
    repair() {
      if (hook.check()) return false;
      try {
        const next = install();
        retire(current);
        current = next;
      } catch {
        gaveUp = true;
        return false;
      }
      if (!hook.check()) gaveUp = true;
      return true;
    },
    dispose() {
      retire(current);
      try {
        const top = slot[key];
        if (retired.has(top)) slot[key] = unwrapRetired(top);
      } catch {
        void 0;
      }
      const hooks = registry.get(owner);
      if (hooks?.get(key) !== hook) return;
      hooks.delete(key);
      if (!hooks.size) registry.delete(owner);
    },
  };

  const hooks = registry.get(owner);
  if (hooks) {
    hooks.set(key, hook);
  } else {
    liveHooks();
    registry.set(owner, new Map([[key, hook]]));
  }
  return hook;
}

export function checkGuardedHooks(): boolean {
  return liveHooks().every((hook) => hook.check());
}

export function repairGuardedHooks(): boolean {
  return liveHooks().filter((hook) => hook.repair()).length > 0;
}
