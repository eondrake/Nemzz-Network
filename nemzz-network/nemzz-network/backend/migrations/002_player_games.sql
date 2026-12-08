-- Players can publish games. Games published by players can wait for admin review.
ALTER TABLE games
  ADD COLUMN review_status VARCHAR(10) NOT NULL DEFAULT 'approved'
    CHECK (review_status IN ('pending', 'approved', 'rejected')),
  ADD COLUMN review_note VARCHAR(500) NOT NULL DEFAULT '',
  ADD COLUMN submitted_at TIMESTAMPTZ;

CREATE INDEX games_review_idx ON games (review_status, submitted_at DESC);
CREATE INDEX games_created_by_idx ON games (created_by);
