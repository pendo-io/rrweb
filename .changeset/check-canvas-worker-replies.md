---
"rrweb": patch
---

Canvas FPS recording drops worker replies that fail validation: a reply must be for a canvas being encoded, with an allowed picture type (`image/webp`, `image/jpeg`, `image/png`), string data, and the requested width and height. A rejected frame reports the canvas as `encode-error` and frees it for the next sample; replies for a canvas not being encoded, or no longer sampled, are dropped without a status. A canvas that leaves and comes back while its reply is pending waits for that reply instead of being asked again at its new size. Error replies with a reason other than `tainted` are reported as `encode-error`.
