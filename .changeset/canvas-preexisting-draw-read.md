---
"rrweb": patch
---

Canvas FPS recording: a WebGL canvas from before `record()` whose last read was blank is read right after the app's next draw call, so redraws from event handlers are captured. The draw wrappers stay while a canvas from before `record()` is unreadable or has not been tagged yet.
