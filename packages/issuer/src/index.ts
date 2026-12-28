/**
 * @builduo/issuer: a small OAuth 2.1 authorization server and OpenID provider for self-hosted
 * Builduo apps. People sign in with a single-use email link, or Google; it issues ES256 JWT access tokens
 * that @builduo/gateway verifies unchanged.
 *
 *   - `worker.ts` (the package's default worker): ready to deploy, configured by env vars.
 *   - `createIssuer`: the same logic with hooks (`sendMail`, …) for custom deployments.
 */
export { createIssuer, isIssuerPath, ISSUER_PATHS, LIMIT_PER_EMAIL, LIMIT_PER_IP } from './issuer.js';
export type { Issuer } from './issuer.js';
export { optionsFromEnv, optionsProblem, configProblem, BASE_SCOPES } from './config.js';
export type { IssuerOptions, IssuerEnv, SignInMail, MailBinding } from './config.js';
export { generateSigningKey, signingKeys, signJwt, SigningKeyError } from './keys.js';
export type { Jwks, PublicJwk, SigningKeys } from './keys.js';
export type { GoogleOptions, GoogleFetch } from './google.js';
export { redirectUriProblem, redirectMatches, isMetadataUrl } from './clients.js';
export type { Client, MetadataFetch } from './clients.js';
export { USER_ID_PATTERN } from './util.js';
export { defaultPages, layout, STYLE, esc, describeScope } from './pages.js';
export type { IssuerPages, SignInView, PasswordView, CheckInboxView, ConsentView, MessageView, MailView } from './pages.js';
export { default as issuerWorker, issuerFor, publicJwks, createIssuerWorker, accounts } from './worker.js';
