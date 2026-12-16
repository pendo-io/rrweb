---
"rrweb": patch
"rrweb-snapshot": patch
"@rrweb/types": patch
---

Canvas FPS recording: an empty read of an unreadable `alpha: false` WebGL canvas (opaque black) is treated as blank, like a transparent one, so it sends one `webgl-blank` status instead of a black picture, in the first picture and in the worker frames (decided on the pixels, before encoding). This holds only until a real frame was sent: after that a black frame is sent like any other, so a fade to black is not lost. A canvas that is rendered all black from the start, or is black at a full snapshot (the encoder resets at every checkout), cannot be told apart from an empty unreadable one and is reported as `webgl-blank`. Readable contexts and other dark pictures are still sent.
