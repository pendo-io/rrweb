---
"rrweb": patch
---

With `sampling.canvas` set to a number, the shadow/slot block check and the canvas mask check now run, in sampling order, only for canvases that hold or take a `maxCanvases` slot, and for left-out canvases whose status would change (a new `limit`, an unreadable canvas, or a resend after a full snapshot). The light-DOM block check still runs for every canvas. Slots, reads and frames are the same as before; blocked and masked canvases still never take a slot, never get a status and are never read. A left-out canvas that already has `limit` is not re-checked while it stays left out: if it moves into blocked or masked content and back, `limit` is not sent again, and if it then takes a slot, `readable` is sent (before, neither was). Canvases blocked in a shadow root or slot, or masked, never get a status, so beyond the limit they are still checked on every tick: pages where most canvases are hidden that way keep today's cost.
