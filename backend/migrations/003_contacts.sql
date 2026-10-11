-- --------------------------------------------------------------------------- --
-- 6. Contacts: a personal address book used to invite by ID quickly
-- --------------------------------------------------------------------------- --
-- Invitations are addressed by `users.id` (§5.2), because an id is unambiguous
-- while a username is only a string somebody can retype with a typo or in another
-- case. The price of ids is that the owner has to know a number, so this table
-- remembers the people already worked with.
--
-- What it is NOT: a directory of accounts. It holds only pairs the caller chose
-- to save, it is never read during a vote, and it carries no information about any
-- assessment. Deleting it removes every trace of the address book, which is why
-- there is no cascade from anywhere else into it.
CREATE TABLE IF NOT EXISTS contacts (
    owner_id   INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    contact_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (owner_id, contact_id)
);

-- The list is read as "my contacts, newest first", which is exactly this index.
CREATE INDEX IF NOT EXISTS contacts_owner_created_idx
    ON contacts (owner_id, created_at DESC);

-- A person cannot be their own contact: there is nothing to remember about
-- yourself, and the invite form already knows your own id.
ALTER TABLE contacts
    DROP CONSTRAINT IF EXISTS contacts_no_self;

ALTER TABLE contacts
    ADD CONSTRAINT contacts_no_self CHECK (owner_id <> contact_id);