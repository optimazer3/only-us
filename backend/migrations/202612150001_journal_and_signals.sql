CREATE INDEX signals_sender_kind_recent ON signals (couple_id, sender_id, kind, created_at DESC);

ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check
    CHECK (kind IN ('hug','miss','touch_wait','touch_match','letter','question','ritual','meeting','memory'));
ALTER TABLE push_preferences ADD COLUMN memories boolean NOT NULL DEFAULT true;

CREATE TABLE memory_comments (
    id uuid PRIMARY KEY,
    memory_id uuid NOT NULL,
    couple_id uuid NOT NULL,
    author_id uuid NOT NULL,
    body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (couple_id, memory_id) REFERENCES memories (couple_id, id) ON DELETE CASCADE,
    FOREIGN KEY (couple_id, author_id) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX memory_comments_recent ON memory_comments (memory_id, created_at DESC, id DESC);
