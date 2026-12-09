---
"rrweb": patch
---

When the browser can't encode WebP (Safari), canvas frames with no transparent pixels are now encoded as JPEG at the configured `quality` instead of PNG, which ignores quality. Frames with any transparency, and the blank baseline, stay PNG, so see-through areas and blank detection are unchanged. Browsers that encode WebP never read the pixels back.
