ALTER TABLE ritual_choices
    DROP CONSTRAINT ritual_choices_choice_check,
    ADD COLUMN custom_text text,
    ADD CONSTRAINT ritual_choices_value_check CHECK (
        (choice IN ('film', 'call', 'photo', 'talk') AND custom_text IS NULL)
        OR (choice = 'custom' AND custom_text IS NOT NULL AND char_length(custom_text) BETWEEN 1 AND 150)
    );

ALTER TABLE touch_rounds
    DROP CONSTRAINT touch_rounds_check1,
    ADD CONSTRAINT touch_rounds_state_check CHECK (
        (status <> 'connected' AND responder_id IS NULL AND matched_at IS NULL AND expires_at IS NULL)
        OR (status IN ('connected', 'expired') AND responder_id IS NOT NULL AND matched_at IS NOT NULL AND expires_at IS NOT NULL)
    );

ALTER TABLE media
    DROP CONSTRAINT media_width_check,
    DROP CONSTRAINT media_height_check,
    ADD CONSTRAINT media_dimensions_check CHECK (
        width BETWEEN 1 AND 12000 AND height BETWEEN 1 AND 12000
        AND width::bigint * height <= 25000000
    );
