-- Applied once under psql --single-transaction. No request content or identity.
CREATE TABLE public.admission_events (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    category text NOT NULL,
    charged_at timestamptz NOT NULL DEFAULT statement_timestamp(),
    units integer NOT NULL,
    CONSTRAINT admission_event_budget CHECK (
        (category = 'groq' AND units BETWEEN 1 AND 7600)
        OR (category = 'submission' AND units = 0)
    )
);

CREATE INDEX admission_events_window ON public.admission_events (category, charged_at);
