-- Krikbuzz Live Schema (executed inside configured search_path schema)

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  team_a TEXT NOT NULL,
  team_b TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'completed')),
  current_cycle INTEGER NOT NULL DEFAULT 1,
  current_script_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS balls (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  cycle INTEGER NOT NULL,
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_num SMALLINT NOT NULL CHECK (over_num BETWEEN 1 AND 20),
  delivery_in_over SMALLINT NOT NULL CHECK (delivery_in_over >= 1),
  runs_off_bat SMALLINT NOT NULL CHECK (runs_off_bat BETWEEN 0 AND 6),
  extras_type TEXT NOT NULL DEFAULT 'none' CHECK (extras_type IN ('none', 'wide', 'noball', 'bye', 'legbye')),
  extras_runs SMALLINT NOT NULL DEFAULT 0 CHECK (extras_runs >= 0),
  is_wicket BOOLEAN NOT NULL DEFAULT FALSE,
  wicket_kind TEXT,
  dismissed_batter TEXT,
  striker TEXT NOT NULL,
  non_striker TEXT NOT NULL,
  bowler TEXT NOT NULL,
  script_id TEXT NOT NULL,
  ball_key TEXT NOT NULL,
  commentary TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_balls_match_seq ON balls (match_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_balls_cycle_over ON balls (match_id, cycle, innings, over_num);
CREATE INDEX IF NOT EXISTS idx_balls_created_at ON balls (created_at);

CREATE TABLE IF NOT EXISTS predictions (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  cycle INTEGER NOT NULL,
  innings SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_num SMALLINT NOT NULL CHECK (over_num BETWEEN 1 AND 20),
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points SMALLINT,
  settled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, match_id, cycle, innings, over_num)
);

CREATE TABLE IF NOT EXISTS leaderboard_scores (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  total_points INTEGER NOT NULL DEFAULT 0,
  predictions_count INTEGER NOT NULL DEFAULT 0,
  exact_hits INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (match_id, user_id)
);

CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_name TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_chat_match_id ON chat_messages (match_id, id DESC);

CREATE TABLE IF NOT EXISTS ai_commentary_cache (
  script_id TEXT NOT NULL,
  ball_key TEXT NOT NULL,
  commentary TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (script_id, ball_key)
);

CREATE TABLE IF NOT EXISTS ball_reactions (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL CHECK (emoji IN ('fire', 'clap', 'shock', 'six')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (match_id, seq, user_id, emoji)
);

CREATE INDEX IF NOT EXISTS idx_reactions_match_seq ON ball_reactions (match_id, seq);
