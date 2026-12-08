---
"rrweb": patch
---

Canvas FPS sampling: a canvas left out by `maxCanvases` that sits in blocked or masked content is no longer walked on every tick. It is walked again on the next tick after any of these: a `class`, `id`, `slot`, `name` or selector attribute changes on the canvas or on an element of its path (ancestors, slots and hosts, up to the page and any parent frame); a slot is renamed; a canvas, slot or iframe is added to or removed from the page or a shadow root on its path; a full snapshot. With a `:`, `+`, `~`, `|` or `\` in `blockSelector` or `maskSelector`, any attribute or child change in those roots counts. Changes that are not DOM mutations (`slot.assign()`, `:hover`, `:focus`, `:checked` set as a property) are picked up by a re-walk at most 2 s after the last one. Slot holders and canvases taking a slot are still walked on every tick.
