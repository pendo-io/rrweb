---
"rrweb-snapshot": patch
"rrweb": patch
---

Canvas first picture: a canvas above 16 MP is scaled down in a single draw, without the step-by-step halving, so 1 px lines are not protected in its first picture. Smaller canvases are unchanged.
