---
"rrweb": patch
---

Adopted stylesheets: the recorder now records in-place changes to `adoptedStyleSheets` (`push`, `splice`, `pop`, index writes, `length = 0`) on shadow roots and documents, coalesced to one event per root per task, and records an empty list so removing every sheet reaches the replay. The replayer applies sheet edits and adoptions in recorded order when fast-forwarding, so a seek no longer adopts a sheet before its rules are filled in.
