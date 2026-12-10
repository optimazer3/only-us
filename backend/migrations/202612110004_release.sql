CREATE TABLE push_preferences (
    user_id uuid PRIMARY KEY REFERENCES users ON DELETE CASCADE,
    enabled boolean NOT NULL DEFAULT false,
    signals boolean NOT NULL DEFAULT true,
    touch boolean NOT NULL DEFAULT true,
    letters boolean NOT NULL DEFAULT true,
    daily boolean NOT NULL DEFAULT true,
    meetings boolean NOT NULL DEFAULT true,
    timezone text NOT NULL DEFAULT 'UTC',
    quiet_start time,
    quiet_end time,
    meeting_minutes integer NOT NULL DEFAULT 60 CHECK (meeting_minutes IN (15, 30, 60, 120)),
    CHECK ((quiet_start IS NULL AND quiet_end IS NULL) OR
           (quiet_start IS NOT NULL AND quiet_end IS NOT NULL AND quiet_start <> quiet_end))
);

CREATE TABLE push_subscriptions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    session_id uuid NOT NULL REFERENCES sessions ON DELETE CASCADE,
    endpoint text NOT NULL UNIQUE,
    p256dh bytea NOT NULL CHECK (octet_length(p256dh) = 65),
    auth_key bytea NOT NULL CHECK (octet_length(auth_key) = 16)
);
CREATE INDEX push_subscriptions_user_idx ON push_subscriptions(user_id);

CREATE TABLE push_outbox (
    notice_id uuid NOT NULL REFERENCES notifications ON DELETE CASCADE,
    device_id uuid NOT NULL REFERENCES push_subscriptions ON DELETE CASCADE,
    available_at timestamptz NOT NULL DEFAULT now(),
    deadline timestamptz NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    PRIMARY KEY (notice_id, device_id)
);
CREATE INDEX push_outbox_due ON push_outbox(available_at);

CREATE FUNCTION queue_push() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.incoming THEN
        INSERT INTO push_outbox (notice_id, device_id, deadline)
        SELECT NEW.id, d.id, NEW.created_at + CASE NEW.kind
            WHEN 'touch_wait' THEN interval '1 hour' WHEN 'touch_match' THEN interval '6 hours'
            WHEN 'meeting' THEN interval '15 minutes' ELSE interval '12 hours' END
        FROM push_subscriptions d
        JOIN sessions s ON s.id = d.session_id AND s.user_id = d.user_id
        JOIN push_preferences p ON p.user_id = d.user_id
        WHERE d.user_id = NEW.user_id AND s.revoked_at IS NULL AND s.expires_at > now() AND p.enabled;
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER notification_push AFTER INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION queue_push();

CREATE TABLE meeting_reminders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    event_id uuid NOT NULL REFERENCES events ON DELETE CASCADE,
    user_id uuid NOT NULL REFERENCES users ON DELETE CASCADE,
    meeting_at timestamptz NOT NULL,
    lead_minutes integer NOT NULL,
    UNIQUE (event_id, user_id, meeting_at, lead_minutes)
);

CREATE TABLE deletion_confirmations (
    couple_id uuid NOT NULL,
    user_id uuid NOT NULL,
    confirmed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (couple_id, user_id),
    FOREIGN KEY (couple_id, user_id) REFERENCES couple_members ON DELETE CASCADE
);
CREATE INDEX upcoming_meetings ON events(starts_at) WHERE kind = 'meeting';

CREATE TABLE media_erasure (id uuid PRIMARY KEY);
