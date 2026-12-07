---
"rrweb": patch
"@rrweb/types": patch
---

Canvas FPS recording reports when it records on the main thread instead of the worker: one `rrweb-canvas-worker` custom event per `record()`, after the first full snapshot and not repeated on checkouts, with payload `{ status: 'main-thread', reason }` where `reason` is `unavailable` (`workerFactory` threw or returned no worker with `postMessage`), `error` (the worker fired `error`, also how a worker blocked by CSP or not found usually fails) or `timeout` (requests timed out in 3 sampling rounds). No canvas id or picture data. Nothing changes while the worker keeps working.
