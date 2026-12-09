-- Transcription history. Timestamps are maintained by the application layer
-- (updated_at is set explicitly in UPDATE statements) so the schema stays portable.
CREATE TABLE IF NOT EXISTS transcriptions (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title             VARCHAR(200) NOT NULL,
  content           TEXT NOT NULL,
  language_detected VARCHAR(16) NOT NULL DEFAULT 'unknown',
  provider          VARCHAR(32) NOT NULL DEFAULT 'manual',
  duration_seconds  NUMERIC(10, 2) NOT NULL DEFAULT 0,
  word_count        INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_transcriptions_created_at ON transcriptions (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_transcriptions_language ON transcriptions (language_detected);
