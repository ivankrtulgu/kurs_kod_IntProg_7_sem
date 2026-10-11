-- --------------------------------------------------------------------------- --
-- 7. Per-owner label for a contact
-- --------------------------------------------------------------------------- --
-- Invitations go out by `users.id`, because an id is unambiguous while a username is
-- only a string someone can retype with a typo or in another case (§5.2). But an id
-- is unreadable in a list: "12, 13, 14" tells the owner nothing about who they are.
--
-- `label` closes that gap WITHOUT touching the account: it is a private note owned
-- by the one who wrote it ("Иван из логистики"), so the owner's own address book is
-- readable while the account itself keeps the username it registered with.
--
-- Deliberately private and deliberately not a nickname:
--   * it is per (owner_id, contact_id), so renaming a contact renames it only in the
--     owner's book and changes nothing for anyone else;
--   * it never reaches the roster, never reaches a lobby, and never reaches an
--     invitation, so it cannot become a way to smuggle a free-text field into the
--     voting path;
--   * ``NULL`` means "no label", and the UI falls back to the username. A contact
--     saved before this migration keeps working unchanged.
--
-- The length cap mirrors `users.username`: a label is a name, not a document, and an
-- unbounded TEXT here would let one owner store an arbitrary payload in a column the
-- rest of the system never reads.
ALTER TABLE contacts
    ADD COLUMN IF NOT EXISTS label TEXT;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'contacts_label_length'
    ) THEN
        ALTER TABLE contacts
            ADD CONSTRAINT contacts_label_length
            CHECK (label IS NULL OR char_length(label) BETWEEN 1 AND 64);
    END IF;
END $$;