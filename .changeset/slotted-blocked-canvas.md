---
"rrweb-snapshot": patch
"rrweb": patch
"@rrweb/utils": patch
---

With `recordCanvas`, the shadow-root canvas block check also follows `assignedSlot`: a canvas slotted (directly or through nested slots) into shadow content that matches `blockClass` or `blockSelector` gets no first picture and no later frames. Later frames re-check on every sample, so moving a canvas into such a slot stops its frames. Slots inside closed shadow roots are not visible to the page (`assignedSlot` is `null`), so those canvases are checked by their light-DOM ancestors only, as before. Canvases with no shadow root or slot on their path are unchanged. The `blockSelector` copy has one element per level, so positional selectors (`:first-child`, `:last-child`, `:only-child`, `:nth-child()`) can match it where they don't on the page and block a slotted or shadow canvas. If that copy can't be built (a quirks-mode page whose Trusted Types policy blocks `DOMParser`), every slotted or shadow canvas is blocked while `blockSelector` is set. Command mode (`sampling.canvas: 'all'`) is not covered: draw calls of a blocked slotted canvas are still recorded. `@rrweb/utils` adds an untainted `assignedSlot` accessor.
