---
"rrweb-snapshot": minor
"rrweb": patch
---

Canvas first frame: `snapshot()` takes `maxCanvases`, and `record()` passes `canvasOptions.maxCanvases` to it when `sampling.canvas` is a number. Only the first `maxCanvases` canvases in DOM order get a first picture; the others, and canvases serialized after the full snapshot (mutations, same-origin iframes), are not read and get `rr_canvasStatus: 'limit'`. Blocked and zero-size canvases don't count, and a canvas that can't be read (`tainted`, `webgl-blank` with `maxDimension`, or a failed read without it) gives its slot back; without `maxDimension`, WebGL canvases keep their slot and are left to the frame loop. On each full snapshot the count restarts and the frame loop picks its canvases again in DOM order, so both read the same canvases. Without `maxCanvases`, or in `'all'` mode, the output is unchanged.
