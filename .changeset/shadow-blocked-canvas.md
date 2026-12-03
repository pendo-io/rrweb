---
"rrweb-snapshot": patch
---

With `recordCanvas`, a canvas inside a shadow root is blocked (never read, no first picture) when an ancestor across shadow roots matches `blockClass` or `blockSelector`, or when `blockSelector` matches a tag-and-attributes copy of its ancestor chain with the shadow roots removed: for example a canvas in the shadow root of an element matching `.private` with `blockSelector: '.private canvas'`, or of a host that gets `blockClass` later. Selectors that depend on siblings, position, `:has()` or element state are not matched across shadow roots. If the check fails, the canvas is blocked. Other nodes and canvases outside shadow roots are unchanged.
