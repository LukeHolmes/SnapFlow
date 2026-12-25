-- Index the evidence_bff_identities.supabase_user_id foreign key
-- (constraint evidence_bff_identities_supabase_user_id_fkey), flagged as an
-- unindexed foreign key by the Supabase performance advisor after 007.
-- Safe to re-run. Not yet applied to the hosted project.

CREATE INDEX IF NOT EXISTS evidence_bff_identities_supabase_user_id_idx
  ON public.evidence_bff_identities (supabase_user_id);
