ALTER TABLE users ADD COLUMN last_seen_at timestamptz;

CREATE TABLE events (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    created_by uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
    kind text NOT NULL CHECK (kind IN ('meeting', 'event')),
    starts_at timestamptz NOT NULL,
    ends_at timestamptz CHECK (ends_at >= starts_at),
    timezone text NOT NULL,
    place text NOT NULL DEFAULT '',
    notes text NOT NULL DEFAULT '',
    version integer NOT NULL DEFAULT 1,
    FOREIGN KEY (couple_id, created_by) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX events_by_date ON events (couple_id, starts_at, id);

CREATE TABLE wishes (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    created_by uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
    category text NOT NULL DEFAULT '',
    done_at timestamptz,
    completed_by uuid,
    version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((done_at IS NULL) = (completed_by IS NULL)),
    FOREIGN KEY (couple_id, created_by) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, completed_by) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX wishes_by_couple ON wishes (couple_id, created_at, id);

CREATE TABLE media (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    owner_id uuid NOT NULL,
    bytes bigint NOT NULL CHECK (bytes > 0),
    width integer NOT NULL CHECK (width BETWEEN 1 AND 2048),
    height integer NOT NULL CHECK (height BETWEEN 1 AND 2048),
    created_at timestamptz NOT NULL DEFAULT now(),
    purge_at timestamptz,
    UNIQUE (couple_id, owner_id, id),
    FOREIGN KEY (couple_id, owner_id) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX media_usage ON media (couple_id) WHERE purge_at IS NULL;

ALTER TABLE users ADD COLUMN avatar_media_id uuid REFERENCES media ON DELETE SET NULL;

CREATE TABLE memories (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    author_id uuid NOT NULL,
    title text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
    body text NOT NULL DEFAULT '',
    event_date date NOT NULL,
    version integer NOT NULL DEFAULT 1,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (couple_id, author_id, id),
    FOREIGN KEY (couple_id, author_id) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX memories_by_date ON memories (couple_id, event_date DESC, created_at DESC, id DESC);

CREATE TABLE memory_media (
    memory_id uuid NOT NULL,
    media_id uuid NOT NULL UNIQUE,
    couple_id uuid NOT NULL,
    owner_id uuid NOT NULL,
    sort_order smallint NOT NULL CHECK (sort_order BETWEEN 0 AND 5),
    PRIMARY KEY (memory_id, sort_order),
    FOREIGN KEY (couple_id, owner_id, memory_id) REFERENCES memories (couple_id, author_id, id) ON DELETE CASCADE,
    FOREIGN KEY (couple_id, owner_id, media_id) REFERENCES media (couple_id, owner_id, id) ON DELETE CASCADE
);
