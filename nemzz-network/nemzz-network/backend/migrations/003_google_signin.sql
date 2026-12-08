-- Sign in with Google: links an account to a Google user id. Accounts created with Google
-- have no password until the player sets one (password_hash = '!google').
ALTER TABLE users ADD COLUMN google_sub VARCHAR(64);
CREATE UNIQUE INDEX users_google_sub_uq ON users (google_sub) WHERE google_sub IS NOT NULL;
