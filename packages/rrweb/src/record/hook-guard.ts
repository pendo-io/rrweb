import { getUntaintedProxy } from '@rrweb/utils';

export type HookProbe = { target: object; call: () => void };

export type GuardedHook = {
  check(): boolean;
  repair(): boolean;
  dispose(): void;
};

type AnyMethod = (...args: never[]) => unknown;

type Installed<F extends AnyMethod> = {
  state: { active: boolean; seen: boolean };
  original: F;
  wrapper: F;
};

const Proxy = getUntaintedProxy();

const guardedHooks = new Map<GuardedHook, (() => boolean) | undefined>();

function isStaleHook(isStale: (() => boolean) | undefined): boolean {
  if (!isStale) return false;
  try {
    return isStale();
  } catch {
    return true;
  }
}

function pruneStaleHooks() {
  guardedHooks.forEach((isStale, hook) => {
    if (isStaleHook(isStale)) hook.dispose();
  });
}

export function guardMethod<F extends AnyMethod>(
  owner: object,
  key: string,
  apply: NonNullable<ProxyHandler<F>['apply']>,
  probe?: HookProbe,
  isStale?: () => boolean,
): GuardedHook {
  const slot = owner as Record<string, F>;
  let probing = Boolean(probe);

  const install = (): Installed<F> => {
    const state = { active: true, seen: false };
    const original = slot[key];
    const wrapper = new Proxy(original, {
      apply(target, thisArg: unknown, args: unknown[]) {
        if (probe && thisArg === probe.target) {
          state.seen = true;
          return target.apply(thisArg, args as never[]);
        }
        if (!state.active) return target.apply(thisArg, args as never[]);
        return apply(target, thisArg, args) as unknown;
      },
    });
    slot[key] = wrapper;
    return { state, original, wrapper };
  };

  let current = install();

  const restore = () => {
    try {
      if (slot[key] === current.wrapper) slot[key] = current.original;
    } catch {
      return;
    }
  };

  const hook: GuardedHook = {
    check() {
      if (!probe || !probing) return true;
      current.state.seen = false;
      try {
        probe.call();
      } catch {
        return current.state.seen;
      }
      return current.state.seen;
    },
    repair() {
      if (hook.check()) return false;
      current.state.active = false;
      try {
        current = install();
      } catch {
        probing = false;
        return false;
      }
      if (!hook.check()) probing = false;
      return true;
    },
    dispose() {
      current.state.active = false;
      restore();
      guardedHooks.delete(hook);
    },
  };

  pruneStaleHooks();
  guardedHooks.set(hook, isStale);
  return hook;
}

export function checkGuardedHooks(): boolean {
  pruneStaleHooks();
  let alive = true;
  guardedHooks.forEach((_isStale, hook) => {
    if (!hook.check()) alive = false;
  });
  return alive;
}

export function repairGuardedHooks(): boolean {
  pruneStaleHooks();
  let repaired = false;
  guardedHooks.forEach((_isStale, hook) => {
    if (hook.repair()) repaired = true;
  });
  return repaired;
}
