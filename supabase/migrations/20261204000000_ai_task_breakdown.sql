-- AI Smart Task Breakdown: ai_usage also accepts the type 'breakdown' (separate usage tracking and daily limits).
-- Backward-compatible: every value allowed before is still allowed. No table, column, policy or data changes.
ALTER TABLE public.ai_usage DROP CONSTRAINT IF EXISTS ai_usage_kind_check;
ALTER TABLE public.ai_usage ADD CONSTRAINT ai_usage_kind_check
  CHECK (kind IN ('direct', 'model', 'unavailable', 'refused', 'planner', 'breakdown'));
