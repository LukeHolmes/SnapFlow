-- Idempotent evidence item creation: guarantee at most one evidence item per
-- (organisation_id, local_capture_id), so a retried POST /v1/evidence/items
-- returns the existing item instead of creating a duplicate.
--
-- 20261112100200 already created
--   CREATE UNIQUE INDEX evidence_items_local_capture_idx ON evidence_items(organisation_id, local_capture_id)
-- and local_capture_id is NOT NULL, so on databases built from these migrations
-- this is a no-op. It is kept as an explicit, re-runnable guard for any
-- environment where that index is missing. Numbered 009 so it does not clash
-- with 008 on the FK-index branch (PR #51).
--
-- Pre-apply check (only matters if the unique index is missing):
--   SELECT organisation_id, local_capture_id, count(*)
--     FROM public.evidence_items GROUP BY 1, 2 HAVING count(*) > 1;
-- If that returns rows, dedupe before applying (see PR description).
-- Not yet applied to the hosted project.

CREATE UNIQUE INDEX IF NOT EXISTS evidence_items_local_capture_idx
  ON public.evidence_items (organisation_id, local_capture_id);
