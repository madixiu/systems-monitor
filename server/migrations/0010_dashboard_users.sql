CREATE TABLE dashboard_users (
    user_id uuid PRIMARY KEY,
    username text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL CHECK (role IN ('viewer', 'operator', 'admin')),
    disabled boolean NOT NULL DEFAULT false,
    failed_logins integer NOT NULL DEFAULT 0,
    locked_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX dashboard_users_username_lower_idx ON dashboard_users (lower(username));

CREATE TABLE dashboard_sessions (
    token_hash text PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES dashboard_users(user_id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX dashboard_sessions_user_idx ON dashboard_sessions (user_id);
