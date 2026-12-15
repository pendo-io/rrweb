---
"rrweb": patch
"rrweb-snapshot": patch
---

Canvas pictures: when `maxDimension` shrinks a canvas, halve it step by step (an odd side halves its even part exactly and copies the last column or row as it is, so edge lines stay) and finish with an exact 2x halving (drawing to twice the target size first when the remaining scale is between 1x and 2x), then the final draw with `imageSmoothingQuality = 'high'`, so 1 px lines stay visible in the worker frames and in the first picture of the full snapshot.
