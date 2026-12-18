-- Home page: daily login reward streak, daily spin, and claimed daily quests.
CREATE TABLE IF NOT EXISTS daily_rewards (
  user_id    BIGINT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  streak     INTEGER NOT NULL DEFAULT 0,
  last_claim DATE,
  last_spin  DATE
);
CREATE TABLE IF NOT EXISTS quest_claims (
  user_id    BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day        DATE NOT NULL,
  quest      VARCHAR(20) NOT NULL,
  reward     INTEGER NOT NULL,
  claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, day, quest)
);
CREATE INDEX IF NOT EXISTS nb_transactions_user_kind_idx ON nb_transactions (user_id, kind, created_at);
