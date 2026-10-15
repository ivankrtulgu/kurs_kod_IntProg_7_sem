-- 006_masked_aggregation.sql -- pairwise additive masks: one row per expert.
--
-- Why this migration exists
-- ------------------------
-- The two-phase relay in 002_smpc.sql kept confidentiality but demanded a second
-- visit from every expert: after uploading sealed shares an expert had to come
-- back, decrypt an inbox and publish a partial aggregate. An expert who closed
-- the tab after phase 1 stalled the whole lobby, and the result only appeared
-- once everybody returned.
--
-- This migration replaces the relay with secure aggregation by PAIRWISE
-- ADDITIVE MASKS. Before submitting, expert i draws one shared secret with every
-- other slot l and adds +m_{i,l} (or -m_{i,l}, by a fixed sign convention) to
-- each of its values. The mask is derived from an ECDH secret the server cannot
-- compute, so the server only ever sees masked rows y_i. When it sums them the
-- masks cancel pairwise and sum_i y_i = sum_i v_i exactly, in the integers --
-- so a single submission per expert is enough and the server can finalize the
-- moment the last one lands. No inbox, no second phase, no return.
--
-- masked_shares holds exactly one row per expert (UNIQUE(lobby_id, slot_index)),
-- which is also the one-submission guard.
--
-- Idempotent like every other migration here (IF NOT EXISTS / CREATE OR REPLACE),
-- because apply_migrations() re-runs all files on every application start.

-- --------------------------------------------------------------------------- --
-- 1. The masked rows
-- --------------------------------------------------------------------------- --
-- values is [y_i[0], ..., y_i[M-1]]: the expert's own vector plus the pairwise
-- masks it added. t_value is the same for the tie correction T_i (NULL where the
-- voting type has no ties). Neither is an assessment the server can attribute:
-- a row is only meaningful added to all the others.
CREATE TABLE IF NOT EXISTS masked_shares (
    id          SERIAL PRIMARY KEY,
    lobby_id    INTEGER NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
    slot_index  INTEGER NOT NULL,
    values      JSONB NOT NULL,   -- [y_i[0], ..., y_i[M-1]]
    t_value     BIGINT,           -- masked T_i, or NULL
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (lobby_id, slot_index)
);

-- The barrier, the fetch-all-slot query and the delete endpoint all filter by
-- lobby alone.
CREATE INDEX IF NOT EXISTS masked_shares_lobby_idx
    ON masked_shares(lobby_id);

-- --------------------------------------------------------------------------- --
-- 2. Read-only compatibility projection
-- --------------------------------------------------------------------------- --
-- The lobby summary projection in app/auth/deps.py names a relation
-- `voting_shares`. It projects (lobby_id, user_id) only -- who took part, which
-- the server is allowed to know -- and never a value or a mask. It is
-- republished here over the new table so the shared projection keeps compiling;
-- this is not a resurrection of the old plaintext share table.
CREATE OR REPLACE VIEW voting_shares AS
SELECT m.lobby_id          AS lobby_id,
       MIN(p.user_id)      AS user_id,
       MIN(m.created_at)   AS created_at
  FROM masked_shares m
  JOIN lobby_participants p
    ON p.lobby_id = m.lobby_id
   AND p.slot_index = m.slot_index
 GROUP BY m.lobby_id, p.user_id;

-- --------------------------------------------------------------------------- --
-- 3. Retire the relay tables
-- --------------------------------------------------------------------------- --
-- share_blobs and slot_aggregates were created by 002_smpc.sql and are dead as
-- of this migration: nothing reads or writes them any more, and the compatibility
-- projection above now points at masked_shares instead. Dropping them keeps the
-- live schema equal to what the documentation describes -- one masked row per
-- expert, no ciphertext relay, no per-slot plaintext partials.
--
-- This runs AFTER the CREATE OR REPLACE VIEW so nothing still depends on
-- share_blobs when it goes. apply_migrations() replays every file on each boot,
-- but 002 recreates both tables (IF NOT EXISTS) and its view just before this file
-- runs, so the drop is consistent on a fresh volume and on every restart alike.
DROP TABLE IF EXISTS share_blobs;
DROP TABLE IF EXISTS slot_aggregates;
