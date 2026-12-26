-- A sign-in waiting for its answer from Google (used once, then deleted)
CREATE TABLE google_sign_ins (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,         -- hash of the cookie of the browser that started it
  request_id TEXT,
  code_verifier TEXT NOT NULL,        -- PKCE towards Google; useless without the client secret
  nonce TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
