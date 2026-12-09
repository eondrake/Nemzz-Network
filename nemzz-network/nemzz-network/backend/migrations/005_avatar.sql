-- Avatars, the catalog (UGC clothing + official hats/faces) and Limited items.
CREATE TABLE avatar_items (
  id          BIGSERIAL PRIMARY KEY,
  creator_id  BIGINT REFERENCES users(id) ON DELETE SET NULL,   -- NULL = official Nemzz item
  type        VARCHAR(12) NOT NULL CHECK (type IN ('shirt', 'tshirt', 'pants', 'hat', 'accessory', 'face')),
  name        VARCHAR(60) NOT NULL,
  description VARCHAR(500) NOT NULL DEFAULT '',
  image_url   TEXT,                                   -- clothing texture (uploaded image)
  data        JSONB NOT NULL DEFAULT '{}'::jsonb,     -- hats/accessories: {preset, colors}; faces: {face}
  is_limited  BOOLEAN NOT NULL DEFAULT FALSE,
  stock       INTEGER CHECK (stock IS NULL OR stock BETWEEN 1 AND 1000000),
  sold        INTEGER NOT NULL DEFAULT 0,
  enabled     BOOLEAN NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT limited_has_stock CHECK (NOT is_limited OR stock IS NOT NULL)
);
CREATE INDEX avatar_items_list_idx ON avatar_items (enabled, type, created_at DESC);
CREATE INDEX avatar_items_creator_idx ON avatar_items (creator_id);

CREATE TABLE user_items (
  user_id     BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id     BIGINT NOT NULL REFERENCES avatar_items(id) ON DELETE CASCADE,
  serial      INTEGER,                                -- copy number for Limited items (#1, #2…)
  acquired_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX user_items_item_idx ON user_items (item_id);

CREATE TABLE avatars (
  user_id    BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data       JSONB NOT NULL,
  thumb_url  TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE reports DROP CONSTRAINT IF EXISTS reports_target_type_check;
ALTER TABLE reports ADD CONSTRAINT reports_target_type_check CHECK (target_type IN ('user', 'message', 'room_message', 'game', 'review', 'item'));

-- Starter items everyone can wear for free
INSERT INTO avatar_items (type, name, description, data) VALUES
  ('face', 'Smile', 'The classic happy face.', '{"face":"smile"}'),
  ('face', 'Big Grin', 'Too happy to hide it.', '{"face":"grin"}'),
  ('face', 'Cool Shades', 'Sunglasses always on.', '{"face":"cool"}'),
  ('face', 'Wink', 'You know what I mean.', '{"face":"wink"}'),
  ('face', 'Joyful', 'Eyes closed, pure joy.', '{"face":"happy"}'),
  ('face', 'Angry', 'Do not touch my coins.', '{"face":"angry"}'),
  ('face', 'Surprised', 'Wait, what?', '{"face":"surprised"}'),
  ('face', 'Sleepy', 'Five more minutes.', '{"face":"sleepy"}'),
  ('face', 'Kitty', ':3', '{"face":"cat"}'),
  ('face', 'Silly', 'Tongue out.', '{"face":"silly"}'),
  ('face', 'Robot', 'Beep boop.', '{"face":"robot"}'),
  ('face', 'Blush', 'Aww.', '{"face":"blush"}'),
  ('hat', 'Red Cap', 'A sporty cap.', '{"preset":"cap","colors":["#c4281c","#f2f3f3"]}'),
  ('hat', 'Blue Cap', 'A sporty cap.', '{"preset":"cap","colors":["#0d69ac","#f2f3f3"]}'),
  ('hat', 'Top Hat', 'Very fancy.', '{"preset":"tophat","colors":["#1b1b1f","#c4281c"]}'),
  ('hat', 'Gold Crown', 'Rule the server.', '{"preset":"crown","colors":["#efb838","#c4281c"]}'),
  ('hat', 'Cozy Beanie', 'Warm and soft.', '{"preset":"beanie","colors":["#6b327c","#f2f3f3"]}'),
  ('hat', 'Cowboy Hat', 'Yeehaw.', '{"preset":"cowboy","colors":["#7c5c46","#3b2a1f"]}'),
  ('hat', 'Party Hat', 'It''s always a party.', '{"preset":"party","colors":["#ff66cc","#f5cd30"]}'),
  ('hat', 'Halo', 'Pure of heart.', '{"preset":"halo","colors":["#fff3a3","#fff3a3"]}'),
  ('hat', 'Devil Horns', 'Mischief.', '{"preset":"horns","colors":["#c4281c","#c4281c"]}'),
  ('hat', 'Bunny Ears', 'Hop hop.', '{"preset":"bunny","colors":["#f2f3f3","#ff98dc"]}'),
  ('accessory', 'Headphones', 'Music on.', '{"preset":"headphones","colors":["#1b1b1f","#33a1ff"]}'),
  ('accessory', 'Nerd Glasses', 'Smart look.', '{"preset":"glasses","colors":["#1b1b1f","#1b1b1f"]}'),
  ('accessory', 'Backpack', 'Ready for adventure.', '{"preset":"backpack","colors":["#287f47","#1b2a35"]}'),
  ('accessory', 'Angel Wings', 'Light as air.', '{"preset":"wings","colors":["#f8f8f8","#f8f8f8"]}'),
  ('accessory', 'Scarf', 'Stylish and warm.', '{"preset":"scarf","colors":["#c4281c","#f5cd30"]}'),
  ('accessory', 'Sword on Back', 'For show. Probably.', '{"preset":"sword","colors":["#a3a2a5","#7c5c46"]}');
