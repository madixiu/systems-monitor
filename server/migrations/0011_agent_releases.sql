CREATE TABLE agent_releases (
    release_id uuid PRIMARY KEY,
    version text NOT NULL,
    target text NOT NULL CHECK (target IN ('windows-x86', 'windows-x64')),
    component text NOT NULL CHECK (component IN ('agent', 'updater')),
    manifest jsonb NOT NULL,
    content bytea NOT NULL,
    created_by text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (version, target, component)
);

CREATE TABLE agent_update_jobs (
    job_id uuid PRIMARY KEY,
    agent_id uuid NOT NULL REFERENCES agents(agent_id),
    release_id uuid NOT NULL REFERENCES agent_releases(release_id),
    status text NOT NULL CHECK (status IN ('queued', 'downloading', 'installing', 'succeeded', 'failed', 'rolled_back', 'cancelled')),
    requested_by text NOT NULL,
    detail text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX agent_update_one_active_idx ON agent_update_jobs (agent_id)
    WHERE status IN ('queued', 'downloading', 'installing');
ALTER TABLE agents ADD COLUMN update_target text;
ALTER TABLE agents ADD COLUMN updater_version text;

CREATE TABLE release_signing_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    generation bigint NOT NULL CHECK (generation > 0),
    public_key text NOT NULL
);
