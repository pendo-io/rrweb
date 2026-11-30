---
"rrweb": minor
"@rrweb/types": minor
---

Canvas FPS recording: canvases that can't be read (`tainted`, `webgl-blank`) only get a `canvasOptions.maxCanvases` slot that no readable canvas needs. Each canvas left out is reported in the `rrweb-canvas-status` custom event (new status `skipped` with reason `limit`, or its unreadable reason), once and again after each full snapshot. When a sampled canvas is removed or becomes unreadable, its slot goes to a left-out canvas.
