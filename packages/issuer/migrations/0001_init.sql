-- @builduo/issuer schema. Times are epoch seconds. Credentials (codes, tokens, links, session ids)
-- are stored only as SHA-256 hashes, so reading the database never yields a usable credential.

CREATE TABLE users (
  id TEXT PRIMARY KEY,                -- usr_ + 26 base32 characters; never reused
  email TEXT NOT NULL UNIQUE,         -- lowercased
  created_at INTEGER NOT NULL,
  blocked_at INTEGER                  -- set by `builduo issuer revoke`
);

CREATE TABLE clients (
  id TEXT PRIMARY KEY,                -- dcr_… for registered clients, the URL for metadata-document clients
  kind TEXT NOT NULL,                 -- 'dcr' | 'cimd'
  name TEXT,
  redirect_uris TEXT NOT NULL,        -- JSON array
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  fetched_at INTEGER                  -- cimd: when the document was last fetched
);

-- An /oauth/authorize request waiting for sign-in or consent
CREATE TABLE auth_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  state TEXT,
  nonce TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE login_links (
  token_hash TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  request_id TEXT,
  browser_hash TEXT NOT NULL,         -- hash of the cookie of the browser that asked for the link
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

CREATE TABLE sessions (
  id_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  csrf TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

CREATE TABLE consents (
  user_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  granted_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, client_id, resource)
);

CREATE TABLE grants (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id),
  client_id TEXT NOT NULL,
  resource TEXT NOT NULL,
  scope TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  revoked_at INTEGER
);
CREATE INDEX grants_user ON grants(user_id);

CREATE TABLE authorization_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope TEXT NOT NULL,
  resource TEXT NOT NULL,
  nonce TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER,
  grant_id TEXT                       -- set on redemption, so a replayed code can revoke what it produced
);

CREATE TABLE refresh_tokens (
  token_hash TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES grants(id),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER                     -- rotated: presenting it again revokes the grant
);
CREATE INDEX refresh_tokens_grant ON refresh_tokens(grant_id);

-- Fixed one-hour windows
CREATE TABLE rate_limits (
  key TEXT NOT NULL,
  window INTEGER NOT NULL,
  count INTEGER NOT NULL,
  PRIMARY KEY (key, window)
);
