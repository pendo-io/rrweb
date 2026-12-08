---
"@rrweb/utils": patch
"rrweb-snapshot": patch
---

`@rrweb/utils` now only trusts a DOM getter or method whose `Function.prototype.toString` text (looked up at load) is exactly the native text for its name, and a getter must also work on a fresh element or shadow root. So bound functions, proxies, `[native code]` in a comment, an own `toString`, a getter from another property or interface, and fake `Zone` originals no longer pass. A page that patches `Function.prototype.toString` before rrweb loads can still pass; zone.js does this, so on Angular pages where zone loads first a getter carrying zone's `OriginalDelegate` marker passes as before. A prototype that passes also keeps its methods at that moment, taking zone.js originals first. `ShadowRoot.prototype.getSelection` is no longer checked; it only exists in Chromium. When the clean-iframe lookup fails, including when the iframe can't be created, the iframe is removed and nothing from the page is cached as checked. The canvas mask and block walks then treat every canvas as masked or blocked and log one `console.warn`. Unpatched pages behave as before.
