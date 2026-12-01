---
"rrweb": patch
---

Canvas FPS recording: remove the WebGL draw wrappers that detect contexts created before `record()` once every canvas present at `record()` is tagged (at most 10 s; none when no canvas exists), and on stop restore a method only if it is still ours, so a wrapper added later by another script is kept.
