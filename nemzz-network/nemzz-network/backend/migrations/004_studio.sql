-- Nemzz Studio: games built inside the app (3D worlds + Lua scripts) and per-player save data.
ALTER TABLE games ALTER COLUMN game_url DROP NOT NULL;
ALTER TABLE games
  ADD COLUMN engine VARCHAR(10) NOT NULL DEFAULT 'url' CHECK (engine IN ('url', 'studio')),
  ADD COLUMN studio_data JSONB;
ALTER TABLE games ADD CONSTRAINT games_url_or_studio CHECK (engine = 'studio' OR game_url IS NOT NULL);

CREATE TABLE studio_projects (
  id            BIGSERIAL PRIMARY KEY,
  owner_id      BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title         VARCHAR(100) NOT NULL,
  data          JSONB NOT NULL,
  thumbnail_url TEXT,
  game_id       BIGINT REFERENCES games(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX studio_projects_owner_idx ON studio_projects (owner_id, updated_at DESC);

-- DataStoreService: each player can only read and write their own data for a game.
CREATE TABLE studio_saves (
  game_id    BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  store      VARCHAR(60) NOT NULL,
  key        VARCHAR(60) NOT NULL,
  value      JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (game_id, user_id, store, key)
);
