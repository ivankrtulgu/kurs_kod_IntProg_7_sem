-- 002_smpc.sql -- encrypted share relay: slots, ciphertext blobs, slot aggregates.
--
-- Why this migration exists
-- ------------------------
-- The first design asked the client to POST all N shares of a secret in one array.
-- That is additive secret sharing, but the server could simply sum the array, so a
-- curious server held every share of every expert and could recompute any single
-- expert's rank. This migration replaces the storage layer with a relay that the
-- server cannot read: each share is encrypted (ECDH P-256 + AES-GCM) to its
-- recipient slot's public key before it leaves the browser, and only the recipient
-- holds the private key needed to open it. The server routes opaque blobs and
-- later sums the PLAINTEXT per-slot partial aggregates the experts publish after
-- decrypting their own inbox.
--
-- Ordering
-- --------
-- 1. Columns on lobby_participants (additive, so an already-populated database
--    keeps its rows and gets NULL slot_index, which reads as "no slot").
-- 2. The new tables.
-- 3. The legacy plaintext-share tables are dropped LAST, after every statement
--    that could still need them, so the migration is safe to run in order on a
--    database created by 001_init.sql.
--
-- Every statement is IF NOT EXISTS (or a guarded DO block) so apply_migrations()
-- stays idempotent, exactly like 001_init.sql.

-- --------------------------------------------------------------------------- --
-- 1. Slot assignment and the per-expert public key
-- --------------------------------------------------------------------------- --
-- slot_index is the SMPC slot k in [0, experts_required). It is handed out at
-- INVITATION time from the order the invited usernames were supplied, so it is
-- stable and public: every expert needs every other slot's index and key long
-- before anybody votes. An invitee beyond experts_required gets NULL, meaning
-- "standby": they hold no slot, cannot be encrypted to, and cannot submit.
ALTER TABLE lobby_participants
    ADD COLUMN IF NOT EXISTS slot_index INTEGER,
    ADD COLUMN IF NOT EXISTS public_key TEXT;

-- One account per slot inside one lobby. Partial, because NULL marks a standby.
CREATE UNIQUE INDEX IF NOT EXISTS lobby_participants_slot_uniq
    ON lobby_participants(lobby_id, slot_index) WHERE slot_index IS NOT NULL;

-- --------------------------------------------------------------------------- --
-- 2. Phase 1: the encrypted relay
-- --------------------------------------------------------------------------- --
-- One row per (sender, recipient, alternative). ciphertext is base64 of
-- iv(12) || ciphertext+tag, i.e. at least 28 bytes decoded, and the server stores
-- it without ever attempting to decrypt it.
--
-- The UNIQUE key doubles as the one-submission-per-expert guard: a second phase-1
-- POST from the same slot collides on an existing row and becomes a 409.
--
-- alt_index is NULL for the tie blob (is_tie = TRUE) and 0..M-1 otherwise. In
-- PostgreSQL a UNIQUE constraint treats NULLs as distinct, which is harmless
-- because a lobby sends at most one tie blob per (sender, recipient) pair.
CREATE TABLE IF NOT EXISTS share_blobs (
    id             SERIAL PRIMARY KEY,
    lobby_id       INTEGER NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
    sender_slot    INTEGER NOT NULL,
    recipient_slot INTEGER NOT NULL,
    alt_index      INTEGER,
    is_tie         BOOLEAN NOT NULL DEFAULT FALSE,
    ciphertext     TEXT NOT NULL,
    created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (lobby_id, sender_slot, recipient_slot, is_tie, alt_index)
);

-- Serves GET /lobbies/{id}/shares/inbox, which only ever reads the caller's own
-- slot, and the barrier query, which counts DISTINCT sender_slot per lobby.
CREATE INDEX IF NOT EXISTS share_blobs_recipient_idx
    ON share_blobs(lobby_id, recipient_slot);

-- --------------------------------------------------------------------------- --
-- 3. Phase 2: the per-slot plaintext aggregates
-- --------------------------------------------------------------------------- --
-- A_k[j] = sum over experts i of s_{i,j,k}, published in the clear by the expert
-- in slot k after it decrypted its inbox and added the share it kept locally.
-- These rows are sums, not assessments: the server never sees a single expert's
-- value, and sum_k A_k[j] = sum_i v_{i,j} exactly.
CREATE TABLE IF NOT EXISTS slot_aggregates (
    id              SERIAL PRIMARY KEY,
    lobby_id        INTEGER NOT NULL REFERENCES lobbies(id) ON DELETE CASCADE,
    slot_index      INTEGER NOT NULL,
    alt_aggregates  JSONB NOT NULL,  -- [A_k[0], ..., A_k[M-1]]
    t_aggregate     INTEGER,         -- this slot's share of sum(T_k), or NULL
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (lobby_id, slot_index)
);

-- --------------------------------------------------------------------------- --
-- 4. Retire the plaintext tables
-- --------------------------------------------------------------------------- --
-- Intentional, not a deprecation: voting_shares and voting_tie_shares stored the
-- additive shares in the clear, which is precisely the capability this redesign
-- removes. The two lines below are ordered so a fresh database (where they were
-- never created) and a migrated one both succeed. lobby_results and audit_log
-- stay exactly as 001_init.sql left them.
-- Both drops must be type-agnostic, because this file rewrites a relation into a
-- different kind of relation and is then re-applied on every application start.
-- `apply_migrations()` re-runs every migration at boot, so on the SECOND boot
-- `voting_shares` already exists as a VIEW, and a plain `DROP TABLE IF EXISTS`
-- fails there with:
--     WrongObjectTypeError: "voting_shares" is not a table
--     HINT: Use DROP VIEW to remove a view.
-- which aborts startup and makes the app unable to restart against a volume that
-- already exists. Resolve relkind first, then issue the matching DROP.
DO $$
DECLARE
    target  TEXT;
    relkind "char";
BEGIN
    FOREACH target IN ARRAY ARRAY['voting_tie_shares', 'voting_shares'] LOOP
        SELECT c.relkind INTO relkind
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public'
           AND c.relname  = target;
        IF relkind IS NULL THEN
            CONTINUE;                       -- absent, or another schema's object
        ELSIF relkind = 'v' THEN
            EXECUTE format('DROP VIEW public.%I', target);
        ELSE
            EXECUTE format('DROP TABLE public.%I', target);
        END IF;
    END LOOP;
END $$;

-- --------------------------------------------------------------------------- --
-- 5. Read-only compatibility projection
-- --------------------------------------------------------------------------- --
-- The lobby summary projection counts how many experts have finished phase 1 and
-- whether the caller is one of them. It is expressed against a relation named
-- voting_shares in app/auth/deps.py, which this change does not own, so the name
-- is republished here as a VIEW over the relay instead of as a table.
--
-- This is NOT a resurrection of the old table: it projects (lobby_id, user_id)
-- only -- who took part, which the server is allowed to know -- and no
-- ciphertext, no share and no assessment can ever be read through it. Direct
-- queries in app/routers/lobbies.py go to share_blobs instead; this exists solely
-- to keep the shared projection compiling against the new schema.
CREATE OR REPLACE VIEW voting_shares AS
SELECT b.lobby_id            AS lobby_id,
       MIN(p.user_id)        AS user_id,
       MIN(b.created_at)     AS created_at
  FROM share_blobs b
  JOIN lobby_participants p
    ON p.lobby_id = b.lobby_id
   AND p.slot_index = b.sender_slot
 GROUP BY b.lobby_id, p.user_id;
