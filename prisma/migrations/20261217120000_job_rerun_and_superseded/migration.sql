-- A job that is RUNNING when the same work is asked for again runs once more when it finishes,
-- instead of the request being dropped (a price changed while the previous push was in flight).
ALTER TABLE "Job" ADD COLUMN "rerunRequested" BOOLEAN NOT NULL DEFAULT false;

-- A DEAD job retried after a newer job for the same work was already queued: that job covers it.
ALTER TYPE "JobStatus" ADD VALUE 'SUPERSEDED';
