-- The name of whoever published a theme, for those who want it shown. It is
-- written with each version they send, so nobody listed before is named.
ALTER TABLE theme_listings ADD COLUMN author_name TEXT;
