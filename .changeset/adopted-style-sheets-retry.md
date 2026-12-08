---
"rrweb": minor
"@rrweb/types": minor
---

Replayer emits `adopted-style-sheets-retry` (`ReplayerEvents.AdoptedStyleSheetsRetry`) with `{ id, target }` each time its missing-sheet retry reassigns the `adoptedStyleSheets` of a shadow root's host or a document, so code that adopts its own sheets there can add them again. No retry, no event.
