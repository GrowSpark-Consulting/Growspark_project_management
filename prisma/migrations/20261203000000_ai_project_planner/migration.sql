-- AI Project Planner table (shared database, schema `project`). Same content as
-- supabase/migrations/20261203000000_ai_project_planner.sql, written for this schema (project.current_user_id()
-- instead of auth.uid()), plus the grants and project_system policy the other tables have.
--
-- Apply as project_migrator:  npx prisma migrate deploy      (only with approval for the shared database)
-- Additive: one new table with its indexes, trigger and policies, and one more allowed value ('planner') for
-- ai_usage.kind. No existing data changes.
-- Undo: DROP TABLE project.ai_project_plans; and restore ai_usage_kind_check without 'planner'.

-- ============================================================================
-- AI Project Planner: one row per planning session
-- ============================================================================
-- A manager uploads a requirements document for one of their projects, picks the team and the dates; the AI
-- drafts tasks; the manager edits and approves; the approved tasks are created through the normal task code.
-- This row keeps that session: its inputs, progress (so a run cut off by a restart can resume), the requirements
-- found, the editable draft (tasks as JSON, at most 40), warnings, and after approval the id of every created
-- task (so a creation that stopped part-way resumes without duplicates). The uploaded file itself is not kept:
-- only its name, page count and SHA-256 fingerprint (in `source`).
-- Only the plan's owner and super admins can see or change it.
-- ============================================================================

CREATE TABLE IF NOT EXISTS project.ai_project_plans (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id  uuid NOT NULL REFERENCES project.projects(id) ON DELETE CASCADE,
  created_by  uuid NOT NULL REFERENCES project.user_profiles(id) ON DELETE CASCADE,
  status      text NOT NULL DEFAULT 'generating',
  stage       text,
  error       text,
  inputs      jsonb NOT NULL DEFAULT '{}'::jsonb,
  source      jsonb NOT NULL DEFAULT '{}'::jsonb,
  analysis    jsonb NOT NULL DEFAULT '{}'::jsonb,
  tasks       jsonb NOT NULL DEFAULT '[]'::jsonb,
  warnings    jsonb NOT NULL DEFAULT '[]'::jsonb,
  approved_by uuid REFERENCES project.user_profiles(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_project_plans_status_check CHECK (status IN ('generating', 'ready', 'creating', 'created', 'failed', 'discarded')),
  CONSTRAINT ai_project_plans_tasks_check CHECK (jsonb_typeof(tasks) = 'array'),
  CONSTRAINT ai_project_plans_warnings_check CHECK (jsonb_typeof(warnings) = 'array')
);
CREATE INDEX IF NOT EXISTS ai_project_plans_owner_idx ON project.ai_project_plans (created_by, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_project_plans_project_idx ON project.ai_project_plans (project_id);

-- updated_at moves on every change (also used to refuse a save made from an out-of-date page)
DROP TRIGGER IF EXISTS ai_project_plans_updated_at ON project.ai_project_plans;
CREATE TRIGGER ai_project_plans_updated_at BEFORE UPDATE ON project.ai_project_plans
  FOR EACH ROW EXECUTE FUNCTION project.update_updated_at_column();

ALTER TABLE project.ai_project_plans ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_project_plans_select ON project.ai_project_plans;
CREATE POLICY ai_project_plans_select ON project.ai_project_plans
  FOR SELECT USING (created_by = project.current_user_id() OR project.user_is_superadmin());
DROP POLICY IF EXISTS ai_project_plans_insert ON project.ai_project_plans;
CREATE POLICY ai_project_plans_insert ON project.ai_project_plans
  FOR INSERT WITH CHECK (created_by = project.current_user_id());
DROP POLICY IF EXISTS ai_project_plans_update ON project.ai_project_plans;
CREATE POLICY ai_project_plans_update ON project.ai_project_plans
  FOR UPDATE USING (created_by = project.current_user_id() OR project.user_is_superadmin())
  WITH CHECK (created_by = project.current_user_id() OR project.user_is_superadmin());
DROP POLICY IF EXISTS ai_project_plans_delete ON project.ai_project_plans;
CREATE POLICY ai_project_plans_delete ON project.ai_project_plans
  FOR DELETE USING (created_by = project.current_user_id() OR project.user_is_superadmin());

-- The planner's AI calls are counted in ai_usage too (kind 'planner'), next to the assistant's
ALTER TABLE project.ai_usage DROP CONSTRAINT IF EXISTS ai_usage_kind_check;
ALTER TABLE project.ai_usage ADD CONSTRAINT ai_usage_kind_check CHECK (kind IN ('direct', 'model', 'unavailable', 'refused', 'planner'));


-- Access for the app's database roles (same as the other tables)
GRANT ALL ON TABLE project.ai_project_plans TO project_user;
GRANT ALL ON TABLE project.ai_project_plans TO project_system;
DROP POLICY IF EXISTS project_system_all ON project.ai_project_plans;
CREATE POLICY project_system_all ON project.ai_project_plans TO project_system USING (true) WITH CHECK (true);
