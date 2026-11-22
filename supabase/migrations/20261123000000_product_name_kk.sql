-- Kazakh product name, shown on the kiosk when it's set to Kazakh (the
-- default). `name` stays the Russian name that 1C sends. name_kk is edited in
-- the admin panel only: the 1C sync never sends it, so syncs don't erase it.
-- NULL means "no translation yet"; the kiosk then shows `name`.
ALTER TABLE products ADD COLUMN name_kk text;
