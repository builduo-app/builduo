---
"create-builduo-app": patch
---

Apps created with `--database d1` get `"deploy": "builduo self-host"`: Builduo hosts Postgres apps only, so `builduo deploy` refused them.
