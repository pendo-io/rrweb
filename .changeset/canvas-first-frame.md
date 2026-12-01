---
"rrweb-snapshot": minor
"rrdom": patch
"rrweb": patch
---

Canvas first frame: when `dataURLOptions.maxDimension` is set, the `rr_dataURL` of a canvas in a snapshot is downscaled to that size and encoded once (any canvas context, including readable WebGL), a blank WebGL canvas without `preserveDrawingBuffer` gets `rr_canvasStatus: 'webgl-blank'`, a tainted canvas gets `rr_canvasStatus: 'tainted'`, and encoding is capped at 30 ms per second; a canvas skipped by that cap is not read and gets `rr_canvasStatus: 'deferred'`. The first frame never goes through rrweb's canvas observers, even if another script wraps `drawImage`. Blocked canvases are never read. Without `maxDimension` the output is unchanged. Replay draws `rr_dataURL` at the canvas size, so a downscaled picture fills the canvas.
