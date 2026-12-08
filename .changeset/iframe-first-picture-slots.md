---
"rrweb-snapshot": patch
---

When `maxCanvases` is set, canvases in a same-origin iframe document get the first-picture slots the top document's full snapshot left free, instead of `rr_canvasStatus: 'limit'`. The slots are shared by every iframe document serialized before the next full snapshot (initial load, reload, iframes added later), so first pictures across all documents stay within `maxCanvases`. Canvases added after a document was serialized still get `limit`. Without `maxCanvases`, the output is unchanged.
