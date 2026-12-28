---
"@builduo/issuer": minor
---

The `accounts` entrypoint: when someone deletes their account in your app, `DELETE /users/<id>` through a service binding makes the issuer forget their address, sign-ins and connected applications. It can't be reached from the internet.
