# Canvas

Canvas is a special HTML element, and will not be recorded by rrweb by default.
There are some options for recording and replaying Canvas.

Enable recording Canvas：

```js
import { record } from '@rrweb/record';

record({
  emit(event) {},
  recordCanvas: true,
});
```

Alternatively enable image snapshot recording of Canvas at a maximum of 15 frames per second：

```js
import { record } from '@rrweb/record';

record({
  emit(event) {},
  recordCanvas: true,
  sampling: {
    canvas: 15,
  },
  // optional image format settings
  dataURLOptions: {
    type: 'image/webp',
    quality: 0.6,
  },
});
```

With image snapshots, a WebGL canvas that reads back fully transparent is reported once as `webgl-blank` in the `rrweb-canvas-status` custom event and keeps its last frame in replay. This also happens when the app really clears the canvas to transparent, so a cleared canvas replays as its last drawn frame.

Image snapshots sample at most `canvasOptions.maxCanvases` canvases (default 5, `Infinity` for no cap). Canvases that can't be read (`tainted`, `webgl-blank`) only get a slot that no readable canvas needs. Each canvas left out is reported once (status `skipped` with reason `limit`, or its unreadable reason), and again after each full snapshot. When a sampled canvas is removed or becomes unreadable, its slot goes to a left-out canvas, which then sends `readable` with its first frame. When `maxCanvases` is set, a full snapshot also takes first pictures of only the first `maxCanvases` canvases in DOM order, and the frame loop starts again from those; the others, and canvases added before the next full snapshot, get `rr_canvasStatus: 'limit'` and are not read until the frame loop gives them a slot. The frame loop samples canvases in the top document and in same-origin iframe documents (not inside a blocked iframe), top-document canvases first, then each iframe document's in DOM order, so `maxCanvases` covers both; canvases in shadow roots added later stay unpictured, and canvases in iframes inside shadow roots keep only their first picture. A same-origin iframe document, serialized when it loads (after the full snapshot, again on each reload, or when the iframe is added later), gives its canvases the first-picture slots the top document left free, in the order they are serialized; the slots are shared by all iframe documents and their reloads and only come back at the next full snapshot, so first pictures across the top document and its iframes stay within `maxCanvases`. Canvases added to an iframe document after it loaded get `rr_canvasStatus: 'limit'`, and iframe canvases over the first-picture time budget get `'deferred'` and keep their slot, as in the top document; the frame loop then gives them pictures like top-document canvases. When an iframe is removed or navigated, its canvases leave the frame loop and free their slots. An iframe that loads after the full snapshot can still get first pictures while top-document canvases added later fill the frame loop; the loop then reports its canvases `limit`, and one over the time budget stays `deferred` with no picture until the next full snapshot. When `sampling.canvas` is a number and `maxCanvases` is a finite positive integer, canvases in shadow roots get only the first-picture slots that unblocked canvases in the top document leave free, so each full snapshot and the frame loop after it read at most `maxCanvases` canvases. The bound is per full snapshot, not per session: shadow canvases pictured at a full snapshot and top-document canvases the frame loop samples later can add up to more. The other shadow canvases get `rr_canvasStatus: 'limit'` and stay unpictured for the whole session, because the frame loop never samples them. With `maxCanvases: Infinity` or `sampling.canvas: 'all'`, every shadow canvas still gets a first picture.

If the worker does not answer a canvas within 5 s, the canvas is freed, reported once as `encode-error`, and sampled again on the next tick; the late answer is dropped (matched by the `seq` the worker echoes; a custom worker that does not echo `seq` has its next answer taken for the current request). An encode slower than 5 s is lost, so very large canvases on slow devices may record no frames; set `dataURLOptions.maxDimension` to keep encodes short. After requests time out in 3 sampling rounds with no reply in time in between, recording switches to the main thread (`fallbackMaxFps`). Whenever image snapshots record on the main thread instead of the worker, one `rrweb-canvas-worker` custom event is sent per `record()`, after the first full snapshot and not repeated on later full snapshots or checkouts, with payload `{ status: 'main-thread', reason }`: `unavailable` (`workerFactory` threw or returned no worker with `postMessage`), `error` (the worker fired `error`, which is also how a worker blocked by CSP or not found usually fails) or `timeout` (3 timed-out rounds). It carries no canvas id or picture data. Nothing is sent while the worker keeps working, or with `recordDOM: false`, which takes no full snapshot. `canvasOptions.maxFrameBytes` caps the `base64` string of a frame: a longer frame is encoded again at a smaller size, up to 2 times, and dropped only if it still does not fit (reported as `encode-error` once per canvas until the next full snapshot, so later drops are silent even after the canvas reports `readable`); no limit by default. If your `emit` drops a canvas frame (for example to keep a byte budget), call `record.canvasFrameDropped(id)` with the frame's `data.id`. That canvas then sends its current picture again on a later sample even if it has not changed, until a frame is kept, and canvases with dropped frames are sampled first, oldest drop first, so one busy canvas can't starve the others. Report only frames that could fit later (with a per-second byte budget, frames no longer than the budget) and set `maxFrameBytes` below the budget: a frame that can never fit is otherwise encoded and sent again on every sample. Like `record.stopCanvas()`, the call goes to the recorder started last, and a call from outside `emit` for a sampled canvas makes it send its picture once more. Only one flag per sampled canvas is kept (no picture), and it is cleared when the canvas stops being sampled. Without this call nothing changes.

`canvasOptions.maskSelector` masks canvases without blocking them: a canvas that matches it, or is rendered inside an element that matches it (checked on the real elements, following slots, shadow hosts and same-origin iframes up to the top document), is recorded as an element with no child nodes (fallback content) that keeps the values of only its `class`, `id`, `width`, `height`, `style` and `hidden` attributes. Other attributes (`title`, `aria-label`, `data-*`, ...) keep their names with empty values, so presence selectors such as Vue's `canvas[data-v-…]` still match. This holds in full snapshots, added nodes and attribute changes, also when canvas recording is off or stopped. Clicks on it still record. A replay without scripts lays out a canvas with no picture from its CSS only, so a box set only by `width` / `height` or by a selector on an attribute value (`[role=img]`) is not kept. A canvas that becomes masked later keeps what was already recorded until the next full snapshot; later changes to it and inside its fallback content are dropped. It gets no first picture and no frames, and its own draw commands are dropped. It gets no `rr_canvasStatus`, so it replays as an empty canvas. Draw calls made while a canvas is masked, or before it is attached into a mask, are not kept, so if the mask is later removed, command mode replays its later draws without the state those calls set (transform, fill style, and so on). A masked canvas drawn into an unmasked one (`drawImage`, `createPattern`, `texImage2D`) shows in that canvas's pictures, and in command mode the whole source canvas is recorded, not only the part drawn. A recorder inside a cross-origin iframe does not see the parent page's mask. For a canvas slotted into a closed shadow root, see below. An invalid selector logs a warning and every canvas is masked.

Closed shadow roots: a light-DOM canvas slotted into shadow content that matches `blockClass`, `blockSelector` or `canvasOptions.maskSelector` is found by following `assignedSlot` for first pictures and image frames. In command mode, `blockClass` / `blockSelector` don't follow slots; `maskSelector` does. In a closed shadow root `assignedSlot` is `null`, so such a canvas is checked by its light-DOM ancestors only and still gets a first picture and frames. The walk stops at the first slot in a closed root, so a marker past it is not seen, even inside an open root nested in it. To keep a canvas out of recordings, block or mask the canvas itself or any light-DOM ancestor of it (a light wrapper, the shadow host, or above), not only the shadow content it is slotted into. This is not handled for any closed root: roots made before `record()` or by declarative shadow DOM (`<template shadowrootmode="closed">`) can't be reached by the recorder, and roots attached after `record()` are left out on purpose so results don't depend on load order. rrweb records nothing inside a closed root, so a canvas that lives inside one is not recorded and never read.

A WebGL context created before `record()` is found by briefly wrapping the WebGL `clear`, `drawArrays` and `drawElements` methods (plus the WebGL2 instanced and range draws). The wrappers are removed once every canvas present at `record()` has a known context or has left the page, and at most 10 s after `record()`, or 60 s while a canvas from before `record()` has not made a WebGL call yet (a 2D canvas never does). They are not installed when no canvas exists at `record()`. On stop or `record.stopCanvas()`, a method is restored only if it is still ours, so a wrapper another script added later stays. Not covered: a pre-existing context that first draws after 60 s, whose canvas is added to the page after `record()`, or whose canvas leaves the page and comes back after the wrappers are removed; draws through `clearBuffer*`, `blitFramebuffer` or extensions (`ANGLE_instanced_arrays`, `WEBGL_multi_draw`); and contexts created in an iframe before the recorder attached to it (see below). These canvases are still recorded, but a blank `preserveDrawingBuffer: false` read is replayed as blank and not reported as `webgl-blank`.

A same-origin iframe gets the same wrapping as the top window (`forcePreserveDrawingBuffer`, the context tag and the draw wrappers) when the recorder attaches to it, which is when it loads, after the full snapshot, again on each reload, or when the iframe is added later. WebGL canvases created in it afterwards are captured like top-level ones. The wrapping is removed when the iframe is removed or navigated, and on stop or `record.stopCanvas()`. A context created in an iframe before the recorder attached is learned from its first draw, like a pre-existing top-level one. A scene the iframe draws once during its own load (an inline script that creates the context and draws before the load event) is not covered: the recorder attaches after load, so the context keeps `preserveDrawingBuffer: false`, the canvas reads blank and gets no `webgl-blank` status. This is the most common iframe pattern and the remaining gap; patching the iframe window when the iframe is inserted is a possible follow-up. Cross-origin and blocked iframes are not touched, and nothing is wrapped when `sampling.canvas` is `'all'`.

Enable replaying Canvas：

```js
import { Replayer } from '@rrweb/replay';

const replayer = new Replayer(events, {
  UNSAFE_replayCanvas: true,
});
replayer.play();
```

**Enabling canvas replay adds `allow-scripts` to the replay iframe and opts out of rrweb's sandbox script-execution protection. Only use `UNSAFE_replayCanvas` for replay data whose risk you accept.**

Alternatively you can stream canvas elements via webrtc with the [rrweb-plugin-canvas-webrtc-record](../../packages/plugins/rrweb-plugin-canvas-webrtc-record/) & [rrweb-plugin-canvas-webrtc-replay](../../packages/plugins/rrweb-plugin-canvas-webrtc-replay) plugins.
For more information see [canvas-webrtc documentation](../../packages/plugins/rrweb-plugin-canvas-webrtc-record/README.md)
