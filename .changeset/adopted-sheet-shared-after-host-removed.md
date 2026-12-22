---
"rrweb": patch
---

Replayer: a constructed sheet whose first host is gone when it is adopted (for example removed earlier while seeking) is kept as a detached sheet, so later rule changes still reach it and the next host that adopts it gets the current rules. Before, those rule changes were dropped and the next host was unstyled after a seek.
