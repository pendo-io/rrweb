---
"rrweb-snapshot": patch
---

When `sampling.canvas` is a number and `maxCanvases` is a finite positive integer, a canvas inside a shadow root gets a first-picture slot only if unblocked canvases in the top document leave one free; otherwise it gets `rr_canvasStatus: 'limit'`, is not read, and stays unpictured for the session. The frame loop only samples canvases in the top document, so before this, shadow canvases early in the DOM could push light-DOM canvases out of the first pictures while the loop still read them, reading more than `maxCanvases` distinct canvases per full snapshot. The bound is per full snapshot, not per session. With `maxCanvases: Infinity`, `sampling.canvas: 'all'` or no `maxCanvases`, the output is unchanged.
