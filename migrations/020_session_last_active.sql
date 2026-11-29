-- Sessions end after a period without activity (IDLE_MINUTES, 20 by default), not only after SESSION_DAYS.
-- 0 = unknown (sessions opened before this change): the next request counts as the start.
ALTER TABLE sessions ADD COLUMN last_active_at BIGINT NOT NULL DEFAULT 0;
