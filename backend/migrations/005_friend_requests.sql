-- --------------------------------------------------------------------------- --
-- 8. Friend requests: an invitation addressed to a person, confirmed by them
-- --------------------------------------------------------------------------- --
-- Why this table exists at all, since `contacts` already holds ids:
--
-- A username is not identity. Anybody may register any unused username, so
-- `Ivan` may be a different person than the one you meant, and a typo lands on
-- nobody at all. An id is unambiguous but useless precisely when it is needed: you
-- learn someone's id at registration and then have no way to look it up.
--
-- So the address book could not be filled in by typing a name, and a request is the
-- only real identity check available here: the person confirms *they* are the one
-- being contacted. Until they do, there is no contact, and therefore no quick
-- invitation -- `PUT /contacts` is gone, because leaving it would make the approval
-- step decorative.
--
-- Nothing here touches a vote. No lobby, slot, share or aggregate is referenced, and
-- a request says only "these two accounts know each other now", which is public
-- knowledge about the roster the moment an invitation goes out anyway.
CREATE TABLE IF NOT EXISTS friend_requests (
    id           SERIAL PRIMARY KEY,
    from_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    to_user_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status       TEXT NOT NULL DEFAULT 'pending',
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    decided_at   TIMESTAMPTZ,
    -- The sender's own note about the recipient ("это Иван из логистики"). It rides
    -- along with the request because with no direct save endpoint, approval is the
    -- only moment at which a contact could arrive already named. It is shown to the
    -- sender only; the recipient never sees the sender's private note about them.
    label        TEXT,
    CONSTRAINT friend_requests_no_self
        CHECK (from_user_id <> to_user_id),
    CONSTRAINT friend_requests_status
        CHECK (status IN ('pending', 'approved', 'declined')),
    -- A pending request has no decision timestamp and a decided one always has it.
    -- Stated as a constraint rather than trusted from application code, because the
    -- list screen reads exactly this pair to decide what the user may click.
    CONSTRAINT friend_requests_decided
        CHECK ((status = 'pending') = (decided_at IS NULL)),
    -- Same cap as `contacts_label_length`; a note is a name, not a document.
    CONSTRAINT friend_requests_label_length
        CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 64)
);

-- At most one *pending* request per ordered pair. The opposite direction is NOT
-- covered here on purpose: a cross-request is refused in the router with a message
-- naming the existing request, which is more useful than a constraint violation, and
-- decided rows must not block a later fresh request.
CREATE UNIQUE INDEX IF NOT EXISTS friend_requests_pending_pair_idx
    ON friend_requests (from_user_id, to_user_id)
 WHERE status = 'pending';

-- The inbox is read as "what is waiting for me", newest last.
CREATE INDEX IF NOT EXISTS friend_requests_inbox_idx
    ON friend_requests (to_user_id, created_at)
 WHERE status = 'pending';