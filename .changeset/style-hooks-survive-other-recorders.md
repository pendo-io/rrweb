---
"rrweb": patch
---

Recorder: when recording stops, the CSSStyleSheet, CSSGroupingRule and CSSStyleDeclaration hooks are taken out only if they are still the installed ones, so a wrapper another script added later is kept. New `record.checkStyleHooks()` tells the host that another rrweb-based recorder (for example Sentry Session Replay when it stops) has removed a hook, and `record.repairStyleHooks()` installs it again without stopping the recording. A rule inserted in a same-origin iframe is recorded once instead of once per full snapshot taken so far, and no longer after stop. `takeFullSnapshot()` first records the DOM changes the mutation observer has not delivered yet, so they no longer arrive a second time after the snapshot; if that fails, the error goes to `errorHandler` and the snapshot is still taken.
