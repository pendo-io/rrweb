---
"@rrweb/utils": patch
"rrweb-snapshot": patch
---

When the `Node`, `Element` or `ShadowRoot` prototype passes the untainted check, `@rrweb/utils` now keeps every getter it checked at that moment, so a page that patches or deletes one later (e.g. `assignedSlot` after `record()`) no longer changes what rrweb reads. `shadowRoot()`, `host()` and `isShadowRoot()` no longer depend on `'shadowRoot'`, `'host'` or `'mode'` being `in` the node, so deleting `Element.prototype.shadowRoot`, `ShadowRoot.prototype.host` or `ShadowRoot.prototype.mode` no longer hides shadow roots from the canvas mask and block walks. Unpatched pages read the same getters as before.
