---
"rrweb": patch
"@rrweb/types": patch
---

Canvas FPS recording reports when it records on the main thread instead of the worker: one `rrweb-canvas-worker` custom event per `record()`, after the first full snapshot, with payload `{ status: 'main-thread', reason }` where `reason` is `unavailable` (the worker could not be created), `error` (the worker fired `error`) or `timeout` (requests timed out in 3 sampling rounds). No canvas id or picture data. Nothing changes while the worker keeps working.
