-- Stable integer id for the external systems API
ALTER TABLE systems ADD COLUMN IF NOT EXISTS seq_id bigserial;
CREATE UNIQUE INDEX IF NOT EXISTS systems_seq_id_idx ON systems (seq_id);
