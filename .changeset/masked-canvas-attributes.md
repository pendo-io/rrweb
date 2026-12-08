---
"rrweb-snapshot": patch
"rrweb": patch
---

Canvas mask: a masked canvas keeps the values of only its `class`, `id`, `width`, `height`, `style` and `hidden` attributes (other attribute names stay, empty) and no child nodes, in full snapshots, added nodes and attribute changes. Without `canvasMaskSelector` / `canvasOptions.maskSelector`, output is unchanged.
