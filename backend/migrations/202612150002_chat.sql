ALTER TABLE media
    ADD COLUMN kind text NOT NULL DEFAULT 'photo',
    ALTER COLUMN width DROP NOT NULL,
    ALTER COLUMN height DROP NOT NULL,
    ADD CONSTRAINT media_kind_dimensions CHECK (
        (kind = 'photo' AND width IS NOT NULL AND height IS NOT NULL)
        OR (kind IN ('mp4', 'mov', 'webm') AND width IS NULL AND height IS NULL)
    );

CREATE TABLE chat_messages (
    id uuid PRIMARY KEY,
    sequence bigint GENERATED ALWAYS AS IDENTITY,
    couple_id uuid NOT NULL,
    author_id uuid NOT NULL,
    recipient_id uuid NOT NULL,
    body text NOT NULL CHECK (char_length(body) <= 4000),
    media_id uuid UNIQUE,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK (body <> '' OR media_id IS NOT NULL),
    CHECK (author_id <> recipient_id),
    FOREIGN KEY (couple_id, author_id) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, recipient_id) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, author_id, media_id) REFERENCES media (couple_id, owner_id, id) ON DELETE CASCADE
);
CREATE INDEX chat_messages_history ON chat_messages (couple_id, sequence DESC);
