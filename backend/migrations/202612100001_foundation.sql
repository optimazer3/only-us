CREATE TABLE users (
    id uuid PRIMARY KEY,
    login text NOT NULL UNIQUE CHECK (login ~ '^[a-z0-9][a-z0-9._-]{2,31}$'),
    password_hash text NOT NULL,
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 60),
    theme text NOT NULL DEFAULT 'system' CHECK (theme IN ('system', 'dark', 'light')),
    presence_consent_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE couples (
    id uuid PRIMARY KEY,
    title text CHECK (char_length(btrim(title)) BETWEEN 1 AND 80),
    relationship_date date,
    timezone text NOT NULL DEFAULT 'UTC',
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE couple_members (
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    user_id uuid NOT NULL UNIQUE REFERENCES users ON DELETE CASCADE,
    slot smallint NOT NULL CHECK (slot IN (1, 2)),
    joined_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (couple_id, user_id),
    UNIQUE (couple_id, slot)
);

CREATE TABLE invites (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    used_at timestamptz,
    revoked_at timestamptz,
    CHECK (expires_at > created_at),
    CHECK (used_at IS NULL OR revoked_at IS NULL)
);
CREATE INDEX invites_couple_active_idx ON invites (couple_id)
    WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE TABLE sessions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    created_at timestamptz NOT NULL DEFAULT now(),
    last_used_at timestamptz NOT NULL DEFAULT now(),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    CHECK (expires_at > created_at)
);
CREATE INDEX sessions_active_user_idx ON sessions (user_id, created_at DESC)
    WHERE revoked_at IS NULL;
