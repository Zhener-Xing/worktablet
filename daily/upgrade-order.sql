-- Run once on the original library_items table. All existing entries keep their
-- previous created_at/id order until a sibling is moved into a specific slot.
SET SESSION lock_wait_timeout = 4;
ALTER TABLE library_items ADD COLUMN sort_order INT UNSIGNED NOT NULL DEFAULT 2147483647, ALGORITHM=INSTANT;
