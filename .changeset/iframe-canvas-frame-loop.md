---
"rrweb": patch
"rrweb-snapshot": patch
---

With image snapshots (`sampling.canvas` a number), the frame loop also samples canvases in same-origin iframe documents, under the same `maxCanvases`, `maxDimension` and `maxFrameBytes` as top-document canvases (top-document canvases first). Canvases in blocked, cross-origin or opaque sandboxed iframes, and blocked or masked canvases, are still never read. An iframe canvas over the first-picture time budget now gets `rr_canvasStatus: 'deferred'` and keeps its slot, like a top-document canvas.
