---
"rrweb": patch
---

Recorder: the CSSStyleSheet and CSSStyleDeclaration hooks no longer overwrite a wrapper another script installed after them when recording stops, and `record.checkStyleHooks()` / `record.repairStyleHooks()` let the host detect and re-install a hook that another rrweb-based recorder removed. Before, a second recorder stopping (for example Sentry Session Replay restarting) silently removed these hooks and later CSS rule changes were not recorded. `takeFullSnapshot` now hands the mutation observer's undelivered records to the mutation buffer first, so a DOM change made just before the snapshot is recorded once instead of also arriving as a later mutation.
