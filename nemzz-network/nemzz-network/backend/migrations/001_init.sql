-- NEMZZ NETWORK — initial schema
-- Runs automatically on server start (scripts/migrate.js). Safe to run once per database.

-- ========== USERS & ACCOUNTS ==========
CREATE TABLE users (
  id               BIGSERIAL PRIMARY KEY,
  username         VARCHAR(20)  NOT NULL,
  email            VARCHAR(254) NOT NULL,
  password_hash    TEXT         NOT NULL,
  role             VARCHAR(12)  NOT NULL DEFAULT 'user'   CHECK (role IN ('user','moderator','admin')),
  status           VARCHAR(12)  NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  suspended_reason TEXT,
  email_verified   BOOLEAN      NOT NULL DEFAULT FALSE,
  chat_muted_until TIMESTAMPTZ,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
  last_seen_at     TIMESTAMPTZ,
  CONSTRAINT username_format CHECK (username ~ '^[A-Za-z0-9_]{3,20}$')
);
CREATE UNIQUE INDEX users_username_lower_uq ON users (LOWER(username));
CREATE UNIQUE INDEX users_email_lower_uq    ON users (LOWER(email));

CREATE TABLE media (
  id         BIGSERIAL PRIMARY KEY,
  owner_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
  mime       VARCHAR(40) NOT NULL CHECK (mime IN ('image/png','image/jpeg','image/webp','image/gif')),
  size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 3145728),
  data       BYTEA NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX media_owner_idx ON media (owner_id);

-- ========== CATEGORIES & GAMES ==========
CREATE TABLE categories (
  id         SERIAL PRIMARY KEY,
  slug       VARCHAR(40) NOT NULL UNIQUE,
  name       VARCHAR(60) NOT NULL,
  icon       VARCHAR(40) NOT NULL DEFAULT 'gamepad-2',
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE games (
  id                   BIGSERIAL PRIMARY KEY,
  slug                 VARCHAR(80) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,80}$'),
  title                VARCHAR(100) NOT NULL,
  short_description    VARCHAR(200) NOT NULL DEFAULT '',
  description          TEXT NOT NULL DEFAULT '',
  category_id          INTEGER REFERENCES categories(id) ON DELETE SET NULL,
  thumbnail_url        TEXT,
  banner_url           TEXT,
  screenshots          JSONB NOT NULL DEFAULT '[]'::jsonb,
  game_url             TEXT NOT NULL,
  supports_multiplayer BOOLEAN NOT NULL DEFAULT FALSE,
  max_players          INTEGER NOT NULL DEFAULT 1 CHECK (max_players BETWEEN 1 AND 100),
  featured             BOOLEAN NOT NULL DEFAULT FALSE,
  enabled              BOOLEAN NOT NULL DEFAULT TRUE,
  play_count           BIGINT  NOT NULL DEFAULT 0,
  created_by           BIGINT REFERENCES users(id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT game_url_https CHECK (game_url ~ '^https://')
);
CREATE INDEX games_category_idx ON games (category_id);
CREATE INDEX games_enabled_featured_idx ON games (enabled, featured);
CREATE INDEX games_play_count_idx ON games (play_count DESC);
CREATE INDEX games_created_idx ON games (created_at DESC);
CREATE INDEX games_title_lower_idx ON games (LOWER(title));

CREATE TABLE game_updates (
  id         BIGSERIAL PRIMARY KEY,
  game_id    BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  title      VARCHAR(120) NOT NULL,
  body       TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX game_updates_game_idx ON game_updates (game_id, created_at DESC);

CREATE TABLE profiles (
  user_id                BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  display_name           VARCHAR(40) NOT NULL DEFAULT '',
  bio                    VARCHAR(500) NOT NULL DEFAULT '',
  avatar_url             TEXT,
  avatar_preset          VARCHAR(20) NOT NULL DEFAULT 'violet',
  banner_url             TEXT,
  favorite_game_id       BIGINT REFERENCES games(id) ON DELETE SET NULL,
  profile_visibility     VARCHAR(10) NOT NULL DEFAULT 'public'   CHECK (profile_visibility IN ('public','friends','private')),
  show_online            BOOLEAN NOT NULL DEFAULT TRUE,
  who_can_message        VARCHAR(10) NOT NULL DEFAULT 'friends'  CHECK (who_can_message IN ('everyone','friends','nobody')),
  who_can_friend         VARCHAR(10) NOT NULL DEFAULT 'everyone' CHECK (who_can_friend IN ('everyone','nobody')),
  accent_color           VARCHAR(10) NOT NULL DEFAULT 'violet',
  reduce_motion          BOOLEAN NOT NULL DEFAULT FALSE,
  compact_mode           BOOLEAN NOT NULL DEFAULT FALSE,
  notify_friend_requests BOOLEAN NOT NULL DEFAULT TRUE,
  notify_messages        BOOLEAN NOT NULL DEFAULT TRUE,
  notify_invites         BOOLEAN NOT NULL DEFAULT TRUE,
  notify_community       BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE sessions (
  id           BIGSERIAL PRIMARY KEY,
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   CHAR(64) NOT NULL UNIQUE,
  user_agent   VARCHAR(300),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at   TIMESTAMPTZ NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE email_tokens (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  purpose    VARCHAR(10) NOT NULL CHECK (purpose IN ('verify','reset')),
  token_hash CHAR(64) NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX email_tokens_user_idx ON email_tokens (user_id, purpose);

-- ========== PLAYER ACTIVITY ==========
CREATE TABLE favorites (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id    BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, game_id)
);
CREATE INDEX favorites_game_idx ON favorites (game_id);

CREATE TABLE recently_played (
  user_id        BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id        BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  play_count     INTEGER NOT NULL DEFAULT 1,
  first_played_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_played_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, game_id)
);
CREATE INDEX recently_played_user_idx ON recently_played (user_id, last_played_at DESC);
CREATE INDEX recently_played_recent_idx ON recently_played (last_played_at DESC);

CREATE TABLE game_reviews (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  game_id    BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  rating     SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  body       VARCHAR(1000) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, game_id)
);
CREATE INDEX game_reviews_game_idx ON game_reviews (game_id, updated_at DESC);

-- ========== SOCIAL ==========
CREATE TABLE friend_requests (
  id           BIGSERIAL PRIMARY KEY,
  sender_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  receiver_id  BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','declined','cancelled')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  responded_at TIMESTAMPTZ,
  CONSTRAINT no_self_request CHECK (sender_id <> receiver_id)
);
-- only one pending request per pair, regardless of direction
CREATE UNIQUE INDEX friend_requests_pending_pair_uq
  ON friend_requests (LEAST(sender_id, receiver_id), GREATEST(sender_id, receiver_id))
  WHERE status = 'pending';
CREATE INDEX friend_requests_receiver_idx ON friend_requests (receiver_id, status);
CREATE INDEX friend_requests_sender_idx ON friend_requests (sender_id, status);

CREATE TABLE friendships (
  user_a     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_b     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_a, user_b),
  CONSTRAINT ordered_pair CHECK (user_a < user_b)
);
CREATE INDEX friendships_b_idx ON friendships (user_b);

CREATE TABLE blocked_users (
  blocker_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blocked_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (blocker_id, blocked_id),
  CONSTRAINT no_self_block CHECK (blocker_id <> blocked_id)
);
CREATE INDEX blocked_users_blocked_idx ON blocked_users (blocked_id);

CREATE TABLE follows (
  follower_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  followed_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (follower_id, followed_id),
  CONSTRAINT no_self_follow CHECK (follower_id <> followed_id)
);
CREATE INDEX follows_followed_idx ON follows (followed_id);

-- ========== PRIVATE MESSAGING ==========
CREATE TABLE conversations (
  id              BIGSERIAL PRIMARY KEY,
  direct_key      VARCHAR(50) UNIQUE,  -- "<smallerId>:<largerId>" for one-to-one chats
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE conversation_members (
  conversation_id      BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  user_id              BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  last_read_message_id BIGINT NOT NULL DEFAULT 0,
  joined_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (conversation_id, user_id)
);
CREATE INDEX conversation_members_user_idx ON conversation_members (user_id);

CREATE TABLE messages (
  id              BIGSERIAL PRIMARY KEY,
  conversation_id BIGINT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  sender_id       BIGINT REFERENCES users(id) ON DELETE SET NULL,
  body            VARCHAR(2000) NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at      TIMESTAMPTZ
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, id DESC);

-- ========== COMMUNITY CHAT ==========
CREATE TABLE chat_rooms (
  id          BIGSERIAL PRIMARY KEY,
  slug        VARCHAR(40) NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9-]{2,40}$'),
  name        VARCHAR(60) NOT NULL,
  description VARCHAR(200) NOT NULL DEFAULT '',
  game_id     BIGINT UNIQUE REFERENCES games(id) ON DELETE CASCADE,
  is_public   BOOLEAN NOT NULL DEFAULT TRUE,
  locked      BOOLEAN NOT NULL DEFAULT FALSE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE room_members (
  room_id      BIGINT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  user_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role         VARCHAR(10) NOT NULL DEFAULT 'member' CHECK (role IN ('member','moderator')),
  muted_until  TIMESTAMPTZ,
  joined_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX room_members_user_idx ON room_members (user_id);

CREATE TABLE room_messages (
  id         BIGSERIAL PRIMARY KEY,
  room_id    BIGINT NOT NULL REFERENCES chat_rooms(id) ON DELETE CASCADE,
  user_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  body       VARCHAR(1000) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at TIMESTAMPTZ,
  deleted_by BIGINT REFERENCES users(id) ON DELETE SET NULL
);
CREATE INDEX room_messages_room_idx ON room_messages (room_id, id DESC);
CREATE INDEX room_messages_recent_idx ON room_messages (created_at DESC);

-- ========== MULTIPLAYER GAME ROOMS ==========
CREATE TABLE game_rooms (
  id         BIGSERIAL PRIMARY KEY,
  code       CHAR(6) NOT NULL UNIQUE,
  name       VARCHAR(60) NOT NULL,
  game_id    BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  host_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  capacity   INTEGER NOT NULL CHECK (capacity BETWEEN 2 AND 100),
  is_private BOOLEAN NOT NULL DEFAULT FALSE,
  status     VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','playing','closed')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  closed_at  TIMESTAMPTZ
);
CREATE INDEX game_rooms_status_idx ON game_rooms (status, game_id);

CREATE TABLE game_room_members (
  room_id   BIGINT NOT NULL REFERENCES game_rooms(id) ON DELETE CASCADE,
  user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ready     BOOLEAN NOT NULL DEFAULT FALSE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (room_id, user_id)
);
CREATE INDEX game_room_members_user_idx ON game_room_members (user_id);

CREATE TABLE game_room_messages (
  id         BIGSERIAL PRIMARY KEY,
  room_id    BIGINT NOT NULL REFERENCES game_rooms(id) ON DELETE CASCADE,
  user_id    BIGINT REFERENCES users(id) ON DELETE SET NULL,
  body       VARCHAR(500) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX game_room_messages_room_idx ON game_room_messages (room_id, id DESC);

-- ========== NOTIFICATIONS, MODERATION, ANNOUNCEMENTS ==========
CREATE TABLE notifications (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  type       VARCHAR(30) NOT NULL CHECK (type IN ('friend_request','friend_accepted','message','friend_online','game_invite','room_invite','announcement','moderation')),
  title      VARCHAR(140) NOT NULL,
  body       VARCHAR(500) NOT NULL DEFAULT '',
  link       VARCHAR(200),
  actor_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
  data       JSONB NOT NULL DEFAULT '{}'::jsonb,
  read_at    TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX notifications_user_idx ON notifications (user_id, id DESC);
CREATE INDEX notifications_unread_idx ON notifications (user_id) WHERE read_at IS NULL;

CREATE TABLE reports (
  id          BIGSERIAL PRIMARY KEY,
  reporter_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  target_type VARCHAR(20) NOT NULL CHECK (target_type IN ('user','message','room_message','game','review')),
  target_id   BIGINT NOT NULL,
  target_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  reason      VARCHAR(40) NOT NULL,
  details     VARCHAR(1000) NOT NULL DEFAULT '',
  snapshot    TEXT,
  status      VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved','dismissed')),
  resolved_by BIGINT REFERENCES users(id) ON DELETE SET NULL,
  resolved_at TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX reports_status_idx ON reports (status, created_at DESC);

CREATE TABLE moderation_actions (
  id             BIGSERIAL PRIMARY KEY,
  moderator_id   BIGINT REFERENCES users(id) ON DELETE SET NULL,
  target_user_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  action         VARCHAR(30) NOT NULL,
  reason         VARCHAR(500) NOT NULL DEFAULT '',
  data           JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX moderation_actions_target_idx ON moderation_actions (target_user_id, created_at DESC);

CREATE TABLE announcements (
  id         BIGSERIAL PRIMARY KEY,
  author_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,
  title      VARCHAR(140) NOT NULL,
  body       VARCHAR(2000) NOT NULL DEFAULT '',
  active     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX announcements_active_idx ON announcements (active, created_at DESC);

-- ========== SEED DATA (structure only — no fake games, users or messages) ==========
INSERT INTO categories (slug, name, icon, sort_order) VALUES
  ('adventure','Adventure','compass',1),
  ('rpg','RPG','swords',2),
  ('action','Action','zap',3),
  ('fighting','Fighting','hand-fist',4),
  ('survival','Survival','tent',5),
  ('sandbox','Sandbox','box',6),
  ('simulation','Simulation','cpu',7),
  ('strategy','Strategy','brain',8),
  ('racing','Racing','car',9),
  ('platformer','Platformer','footprints',10),
  ('puzzle','Puzzle','puzzle',11),
  ('multiplayer','Multiplayer','users',12),
  ('horror','Horror','ghost',13),
  ('casual','Casual','smile',14);

INSERT INTO chat_rooms (slug, name, description) VALUES
  ('general','General','Talk about anything game-related with the whole community.'),
  ('looking-for-group','Looking for Group','Find teammates and squads for multiplayer games.'),
  ('help','Help & Support','Questions about Nemzz Network, accounts and games.');
