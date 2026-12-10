CREATE TABLE signals (
    sender_id uuid NOT NULL,
    client_request_id uuid NOT NULL,
    couple_id uuid NOT NULL,
    receiver_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('hug', 'miss')),
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (sender_id, client_request_id),
    FOREIGN KEY (couple_id, sender_id) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, receiver_id) REFERENCES couple_members ON DELETE CASCADE,
    CHECK (sender_id <> receiver_id)
);

CREATE TABLE touch_rounds (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    initiator_id uuid NOT NULL,
    responder_id uuid,
    status text NOT NULL CHECK (status IN ('waiting','connected','expired','cancelled')),
    initiated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    matched_at timestamptz,
    expires_at timestamptz,
    version integer NOT NULL DEFAULT 1,
    FOREIGN KEY (couple_id, initiator_id) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, responder_id) REFERENCES couple_members ON DELETE CASCADE,
    CHECK (responder_id IS NULL OR responder_id <> initiator_id),
    CHECK ((status IN ('connected', 'expired')) = (responder_id IS NOT NULL AND matched_at IS NOT NULL AND expires_at IS NOT NULL)),
    CHECK (expires_at IS NULL OR expires_at = matched_at + interval '6 hours')
);
CREATE UNIQUE INDEX one_active_touch ON touch_rounds (couple_id) WHERE status IN ('waiting', 'connected');

CREATE TABLE touch_requests (
    actor_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    key uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (actor_id, key)
);

CREATE TABLE moods (
    author_id uuid PRIMARY KEY,
    couple_id uuid NOT NULL,
    mood text NOT NULL CHECK (mood IN ('happy','calm','miss','tired','sad','support')),
    note text NOT NULL DEFAULT '',
    shared_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    FOREIGN KEY (couple_id, author_id) REFERENCES couple_members ON DELETE CASCADE
);

CREATE TABLE questions (id smallint PRIMARY KEY, prompt text NOT NULL);
INSERT INTO questions (id,prompt) VALUES
    (1,'Какой наш день хотелось бы прожить ещё раз?'),
    (2,'Какая мелочь сегодня напомнила тебе обо мне?'),
    (3,'Какое место тебе хочется увидеть вместе?'),
    (4,'Какой звук, запах или вкус напоминает тебе о нас?'),
    (5,'Что из того, что мы делаем вместе, хочется повторять чаще?'),
    (6,'Как бы выглядело наше идеальное ленивое воскресенье?'),
    (7,'Какую маленькую традицию нам стоит придумать?'),
    (8,'Что тебя удивило во мне, когда мы познакомились?'),
    (9,'Какой песней можно было бы закончить наш сегодняшний день?'),
    (10,'Какие слова поддержки ты хочешь услышать сегодня?'),
    (11,'Какой совместный план тебя сейчас радует?'),
    (12,'За какую общую мелочь ты сегодня благодарен или благодарна?');

CREATE TABLE daily_questions (
    couple_id uuid NOT NULL REFERENCES couples ON DELETE CASCADE,
    local_date date NOT NULL,
    question_id smallint NOT NULL REFERENCES questions,
    revealed_at timestamptz,
    PRIMARY KEY (couple_id, local_date)
);

CREATE TABLE question_answers (
    couple_id uuid NOT NULL,
    local_date date NOT NULL,
    user_id uuid NOT NULL,
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000),
    PRIMARY KEY (couple_id, local_date, user_id),
    FOREIGN KEY (couple_id, local_date) REFERENCES daily_questions ON DELETE CASCADE,
    FOREIGN KEY (couple_id, user_id) REFERENCES couple_members ON DELETE CASCADE
);

CREATE TABLE ritual_choices (
    couple_id uuid NOT NULL,
    local_date date NOT NULL,
    user_id uuid NOT NULL,
    choice text NOT NULL CHECK (choice IN ('film','call','photo','talk')),
    PRIMARY KEY (couple_id, local_date, user_id),
    FOREIGN KEY (couple_id, user_id) REFERENCES couple_members ON DELETE CASCADE
);

CREATE TABLE letters (
    id uuid PRIMARY KEY,
    couple_id uuid NOT NULL,
    sender_id uuid NOT NULL,
    receiver_id uuid,
    body text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 4000),
    created_at timestamptz NOT NULL DEFAULT now(),
    sent_at timestamptz,
    opened_at timestamptz,
    CHECK (sender_id <> receiver_id),
    CHECK ((receiver_id IS NULL) = (sent_at IS NULL)),
    CHECK (opened_at IS NULL OR opened_at >= sent_at),
    FOREIGN KEY (couple_id, sender_id) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, receiver_id) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX letters_by_couple ON letters (couple_id, created_at DESC, id DESC);

CREATE TABLE notifications (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    couple_id uuid NOT NULL,
    user_id uuid NOT NULL,
    actor_id uuid,
    kind text NOT NULL CHECK (kind IN ('hug','miss','touch_wait','touch_match','letter','question','ritual','meeting')),
    entity_id uuid NOT NULL,
    incoming boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    read_at timestamptz,
    UNIQUE (user_id, kind, entity_id, incoming),
    FOREIGN KEY (couple_id, user_id) REFERENCES couple_members ON DELETE CASCADE,
    FOREIGN KEY (couple_id, actor_id) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX notifications_by_user ON notifications (user_id, created_at DESC, id DESC);
CREATE INDEX notifications_unread ON notifications (user_id) WHERE incoming AND read_at IS NULL;
