-- 001_init.sql -- contract docs/architecture.md section 2 (raw SQL, no ORM).
-- Every statement is IF NOT EXISTS so apply_migrations() is idempotent.

CREATE TABLE IF NOT EXISTS users (
    id            SERIAL PRIMARY KEY,
    username      TEXT UNIQUE NOT NULL,
    password_hash TEXT NOT NULL,
    role          TEXT DEFAULT 'expert',
    created_at    TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS lobbies (
    id                SERIAL PRIMARY KEY,
    owner_id          INTEGER REFERENCES users(id),
    title             TEXT NOT NULL,
    description       TEXT,
    voting_type       TEXT NOT NULL,   -- ranking|scores|single_choice|ranking_with_ties
    alternatives      JSONB NOT NULL,  -- ["A","B","C"]
    experts_required  INTEGER NOT NULL,
    status            TEXT DEFAULT 'active',  -- active|completed
    created_at        TIMESTAMPTZ DEFAULT NOW(),
    completed_at      TIMESTAMPTZ,
    -- + extensions (D4): score range, only meaningful for voting_type='scores'
    score_min         INTEGER,
    score_max         INTEGER
);

CREATE TABLE IF NOT EXISTS lobby_participants (
    id           SERIAL PRIMARY KEY,
    lobby_id     INTEGER REFERENCES lobbies(id),
    user_id      INTEGER REFERENCES users(id),
    invite_token TEXT UNIQUE NOT NULL,
    token_used   BOOLEAN DEFAULT FALSE,
    joined_at    TIMESTAMPTZ,
    UNIQUE(lobby_id, user_id)
);

-- KEY TABLE: shares only, raw assessments are NEVER stored.
CREATE TABLE IF NOT EXISTS voting_shares (
    id                SERIAL PRIMARY KEY,
    lobby_id          INTEGER REFERENCES lobbies(id),
    user_id           INTEGER REFERENCES users(id),
    alternative_index INTEGER NOT NULL,
    shares            JSONB NOT NULL,  -- array of exactly K integers
    created_at        TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(lobby_id, user_id, alternative_index)  -- + one vote per expert
);

-- + extension (D1): shares of the tie correction T_k, their sum is sum(T_k)
CREATE TABLE IF NOT EXISTS voting_tie_shares (
    id         SERIAL PRIMARY KEY,
    lobby_id   INTEGER REFERENCES lobbies(id),
    user_id    INTEGER REFERENCES users(id),
    t_shares   JSONB NOT NULL,  -- array of exactly K integers
    created_at TIMESTAMPTZ DEFAULT NOW(),
    UNIQUE(lobby_id, user_id)
);

CREATE TABLE IF NOT EXISTS lobby_results (
    id           SERIAL PRIMARY KEY,
    lobby_id     INTEGER REFERENCES lobbies(id) UNIQUE,
    totals       JSONB NOT NULL,  -- {"0": 12, "1": 8, ...} keys = alternative_index
    borda_scores JSONB,           -- {"0": 33, ...} or NULL
    concordance_w REAL,           -- or NULL
    ranking      JSONB,           -- [{"index":0,"total":12,"borda":33,"position":1}, ...]
    computed_at  TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS audit_log (
    id         SERIAL PRIMARY KEY,
    user_id    INTEGER REFERENCES users(id),
    lobby_id   INTEGER REFERENCES lobbies(id),
    action     TEXT NOT NULL,  -- register|login|create_lobby|invite|join|submit_shares
    created_at TIMESTAMPTZ DEFAULT NOW()
);
