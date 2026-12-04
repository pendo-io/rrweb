---
"rrweb": patch
"@rrweb/types": patch
---

Canvas FPS recording times out worker requests: a canvas with no reply after 5 s is freed, reported once as `encode-error`, and sampled again on the next tick; the late reply is dropped and the worker forgets the canvas's last frame. After requests time out in 3 sampling rounds with no reply in time in between, recording switches to the main thread. Encode requests carry a `seq` that the built-in worker echoes; a worker that does not echo it has its next reply taken as the answer to the current request. New `canvasOptions.maxFrameBytes` drops frames whose `base64` string is longer than it, reported once per canvas until the next full snapshot (default: no limit).
