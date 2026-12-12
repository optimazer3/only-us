ALTER TABLE memories ADD UNIQUE (couple_id, id);

CREATE TABLE memory_reactions (
    memory_id uuid NOT NULL,
    couple_id uuid NOT NULL,
    user_id uuid NOT NULL,
    reaction text NOT NULL CHECK (reaction IN ('heart', 'love', 'hands', 'touched', 'sparkle')),
    PRIMARY KEY (memory_id, user_id),
    FOREIGN KEY (couple_id, memory_id) REFERENCES memories (couple_id, id) ON DELETE CASCADE,
    FOREIGN KEY (couple_id, user_id) REFERENCES couple_members ON DELETE CASCADE
);
