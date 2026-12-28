---
"@builduo/gateway": patch
---

A gateway that has just started answers requests that arrive together. Before, all but the first could get a 503, "Cannot verify tokens right now", while the signing keys were being fetched.
