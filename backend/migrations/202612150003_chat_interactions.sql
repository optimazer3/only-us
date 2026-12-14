ALTER TABLE notifications DROP CONSTRAINT notifications_kind_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_kind_check CHECK (
    kind IN ('hug','miss','touch_wait','touch_match','letter','question','ritual','meeting','memory','chat')
);

ALTER TABLE chat_messages ADD UNIQUE (couple_id, id);
ALTER TABLE chat_messages ADD COLUMN reply_id uuid;
ALTER TABLE chat_messages ADD FOREIGN KEY (couple_id, reply_id)
    REFERENCES chat_messages (couple_id, id) ON DELETE SET NULL (reply_id);

CREATE TABLE chat_reactions (
    couple_id uuid NOT NULL,
    message_id uuid NOT NULL,
    user_id uuid NOT NULL,
    reaction text NOT NULL CHECK (reaction IN ('heart','love','hands','touched','sparkle')),
    PRIMARY KEY (message_id, user_id),
    FOREIGN KEY (couple_id, message_id) REFERENCES chat_messages (couple_id, id) ON DELETE CASCADE,
    FOREIGN KEY (couple_id, user_id) REFERENCES couple_members ON DELETE CASCADE
);
