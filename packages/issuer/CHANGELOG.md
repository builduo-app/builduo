# @builduo/issuer

## 0.8.0

### Minor Changes

- c7358af: The `accounts` entrypoint: when someone deletes their account in your app, `DELETE /users/<id>` through a service binding makes the issuer forget their address, sign-ins and connected applications. It can't be reached from the internet.

## 0.7.0

### Minor Changes

- 90a17f6: `/sign-out?post_logout_redirect_uri=<url>` returns people to your app after signing out. Only origins in `RESOURCES` or `CORS_ORIGINS` are followed; any other address shows the signed-out page as before.

### Patch Changes

- 90a17f6: ChatGPT can connect: a client metadata document that lists `none` among `token_endpoint_auth_methods_supported` is accepted, whatever method it prefers.

## 0.6.0

### Minor Changes

- a173505: A demo account that signs in with a password (`DEMO_EMAIL`, `DEMO_PASSWORD`), for app directory reviewers who can't receive an email link. Custom pages can replace its page with `password`.

## 0.5.0

### Minor Changes

- efd528c: Sign in with Google next to the email link: set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and apply `migrations/0002_google_sign_in.sql`. Self-hosters can also replace the sign-in pages and their content-security-policy.
