---
"rrweb": patch
"@rrweb/types": patch
---

Canvas frames: `record.canvasFrameDropped(id)` lets `emit` report a frame it dropped; that canvas sends its current picture again on a later sample even if unchanged, and canvases with dropped frames are sampled first so none starves. A frame over `canvasOptions.maxFrameBytes` is encoded again smaller (at most 2 times) before it is dropped. Nothing changes without these.
