-- NEBLOCK: the Nemzz currency. Players earn it by being online and spend it on items and game passes.
ALTER TABLE users ADD COLUMN IF NOT EXISTS neblock BIGINT NOT NULL DEFAULT 0;
ALTER TABLE users ADD CONSTRAINT users_neblock_nonneg CHECK (neblock >= 0);

CREATE TABLE nb_transactions (
  id         BIGSERIAL PRIMARY KEY,
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount     BIGINT NOT NULL,                 -- + earned/received, - spent
  kind       VARCHAR(20) NOT NULL,            -- online, item, item_sale, pass, pass_sale, admin
  note       VARCHAR(200) NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX nb_tx_user_idx ON nb_transactions (user_id, created_at DESC);

ALTER TABLE avatar_items ADD COLUMN IF NOT EXISTS price INTEGER NOT NULL DEFAULT 0;
ALTER TABLE avatar_items ADD CONSTRAINT avatar_items_price_range CHECK (price BETWEEN 0 AND 1000000);

-- Game passes: perks that players buy for one game (VIP, double coins, a special sword…)
CREATE TABLE gamepasses (
  id          BIGSERIAL PRIMARY KEY,
  game_id     BIGINT NOT NULL REFERENCES games(id) ON DELETE CASCADE,
  name        VARCHAR(60) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  image_url   TEXT,
  price       INTEGER NOT NULL CHECK (price BETWEEN 1 AND 1000000),
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  sold        INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX gamepasses_game_idx ON gamepasses (game_id);
CREATE TABLE gamepass_owners (
  pass_id   BIGINT NOT NULL REFERENCES gamepasses(id) ON DELETE CASCADE,
  user_id   BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bought_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (pass_id, user_id)
);

-- Published animations (Nemzz Studio): games load them by ID, like nemzz://anim/123
CREATE TABLE animations (
  id         BIGSERIAL PRIMARY KEY,
  creator_id BIGINT REFERENCES users(id) ON DELETE SET NULL,
  name       VARCHAR(60) NOT NULL,
  rig        VARCHAR(4) NOT NULL DEFAULT 'R15' CHECK (rig IN ('R6', 'R15')),
  data       JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Prices for official hats, accessories and body parts (shirts, pants and faces stay free).
UPDATE avatar_items SET price = 25 WHERE creator_id IS NULL AND type IN ('hat', 'accessory') AND NOT is_limited;
UPDATE avatar_items SET price = 60 WHERE creator_id IS NULL AND type IN ('torso', 'leftArm', 'rightArm', 'leftLeg', 'rightLeg');
UPDATE avatar_items SET price = 80 WHERE creator_id IS NULL AND type = 'head';
UPDATE avatar_items SET price = 500 WHERE creator_id IS NULL AND name = 'Headless';
