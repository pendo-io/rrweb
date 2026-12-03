---
"rrweb-snapshot": minor
"rrweb": minor
---

Canvas mask: `snapshot()` takes `canvasMaskSelector` and `record()` takes `canvasOptions.maskSelector`. A canvas that matches it, or is rendered inside a match (across slots, shadow roots and same-origin iframes), is recorded as a normal element but gets no first picture, no frames and none of its own draw commands. A masked canvas drawn into an unmasked one still shows there. An invalid selector logs a warning and stops all canvas reads. `record.supportsCanvasMaskSelector` is `true`. Without the option, output is unchanged.
