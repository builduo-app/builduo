# @builduo/issuer

## 0.6.0

### Minor Changes

- a173505: A demo account that signs in with a password (`DEMO_EMAIL`, `DEMO_PASSWORD`), for app directory reviewers who can't receive an email link. Custom pages can replace its page with `password`.

## 0.5.0

### Minor Changes

- efd528c: Sign in with Google next to the email link: set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET`, and apply `migrations/0002_google_sign_in.sql`. Self-hosters can also replace the sign-in pages and their content-security-policy.
