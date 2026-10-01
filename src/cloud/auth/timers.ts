/**
 * Interval timers for the identity modules (the ACL's stat check, the revocation sweep). Injected so tests drive
 * them with a manual scheduler and a fake `Clock` instead of waiting (spec §13.11 "an injected clock"); the real
 * ones are `unref()`'d so a gateway that closed everything else exits.
 */

export type IntervalHandle = { readonly __interval: true };

export interface Timers {
  setInterval(fn: () => void | Promise<void>, ms: number): IntervalHandle;
  clearInterval(handle: IntervalHandle): void;
}

export const realTimers: Timers = {
  setInterval(fn, ms) {
    const h = setInterval(() => {
      void Promise.resolve()
        .then(fn)
        .catch(() => undefined);
    }, ms);
    h.unref();
    return h as unknown as IntervalHandle;
  },
  clearInterval(handle) {
    clearInterval(handle as unknown as NodeJS.Timeout);
  },
};
