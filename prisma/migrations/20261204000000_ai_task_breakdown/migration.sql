-- AI Smart Task Breakdown (shared database, schema `project`). Same content as
-- supabase/migrations/20261204000000_ai_task_breakdown.sql, written for this schema.
--
-- Apply as project_migrator:  npx prisma migrate deploy      (only with approval for the shared database)
-- Backward-compatible: the type check of ai_usage is replaced by one that allows every value it allowed before plus
-- 'breakdown' (AI task breakdowns get their own usage tracking and daily limits). No table, column, policy or data
-- changes; nothing is dropped or recreated except this one check constraint, inside one transaction.
-- Undo: restore the check without 'breakdown' (after removing or retyping any 'breakdown' rows).

BEGIN;
ALTER TABLE project.ai_usage DROP CONSTRAINT IF EXISTS ai_usage_kind_check;
ALTER TABLE project.ai_usage ADD CONSTRAINT ai_usage_kind_check
  CHECK (kind IN ('direct', 'model', 'unavailable', 'refused', 'planner', 'breakdown'));
COMMIT;
