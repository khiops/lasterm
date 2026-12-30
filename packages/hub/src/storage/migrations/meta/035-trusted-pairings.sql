-- Whether "Trust this device" was ticked when the credential was paired (#96): the start-up sweep
-- keeps such a row. Every row from before was not.
ALTER TABLE auth_tokens ADD COLUMN trusted INTEGER NOT NULL DEFAULT 0 CHECK (trusted IN (0, 1));
