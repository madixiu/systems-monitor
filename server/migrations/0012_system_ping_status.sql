ALTER TABLE systems
    ADD COLUMN ping_reachable boolean,
    ADD COLUMN ping_checked_at timestamptz,
    ADD COLUMN ping_address text;
