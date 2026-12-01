-- AI assistant tables (shared database, schema `project`). Same content as
-- supabase/migrations/20261201000000_ai_assistant.sql, written for this schema (project.current_user_id() instead of
-- auth.uid()), plus the grants and project_system policies the other tables have.
--
-- Apply as project_migrator:  npx prisma migrate deploy      (only with approval for the shared database)
-- Additive: three new tables, their indexes and policies. No existing table changes.
-- Undo: DROP TABLE project.ai_usage, project.ai_messages, project.ai_conversations;

-- ============================================================================
-- AI assistant (Phase 1): conversations, messages and usage
-- ============================================================================
-- The assistant for super admins and managers is read-only. These tables keep only what it needs:
--   * ai_conversations / ai_messages: the user's own chat. A message stores its text and small metadata
--     (which tools ran, with which arguments, and the ids of the projects / tasks / people it referred to, for
--     follow-up questions). No copies of project data are stored.
--   * ai_usage: one row per question, for daily limits and cost tracking (tokens, provider, model).
-- Everyone sees only their own rows; super admins can read all usage rows.
-- ============================================================================

CREATE TABLE IF NOT EXISTS project.ai_conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES project.user_profiles(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_conversations_user_idx ON project.ai_conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS project.ai_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES project.ai_conversations(id) ON DELETE CASCADE,
  role            text NOT NULL,
  content         text NOT NULL,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_messages_role_check CHECK (role IN ('user', 'assistant'))
);
CREATE INDEX IF NOT EXISTS ai_messages_conversation_idx ON project.ai_messages (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS project.ai_usage (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES project.user_profiles(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES project.ai_conversations(id) ON DELETE SET NULL,
  kind            text NOT NULL,
  provider        text,
  model           text,
  input_tokens    integer NOT NULL DEFAULT 0,
  output_tokens   integer NOT NULL DEFAULT 0,
  latency_ms      integer,
  status          text NOT NULL DEFAULT 'ok',
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_usage_kind_check CHECK (kind IN ('direct', 'model', 'unavailable', 'refused'))
);
CREATE INDEX IF NOT EXISTS ai_usage_user_day_idx ON project.ai_usage (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_usage_created_idx ON project.ai_usage (created_at DESC);

ALTER TABLE project.ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.ai_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE project.ai_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_conversations_own ON project.ai_conversations;
CREATE POLICY ai_conversations_own ON project.ai_conversations
  FOR ALL USING (user_id = project.current_user_id()) WITH CHECK (user_id = project.current_user_id());

DROP POLICY IF EXISTS ai_messages_own ON project.ai_messages;
CREATE POLICY ai_messages_own ON project.ai_messages
  FOR ALL USING (EXISTS (SELECT 1 FROM project.ai_conversations c WHERE c.id = conversation_id AND c.user_id = project.current_user_id()))
  WITH CHECK (EXISTS (SELECT 1 FROM project.ai_conversations c WHERE c.id = conversation_id AND c.user_id = project.current_user_id()));

DROP POLICY IF EXISTS ai_usage_select ON project.ai_usage;
CREATE POLICY ai_usage_select ON project.ai_usage
  FOR SELECT USING (user_id = project.current_user_id() OR project.user_is_superadmin());
DROP POLICY IF EXISTS ai_usage_insert ON project.ai_usage;
CREATE POLICY ai_usage_insert ON project.ai_usage
  FOR INSERT WITH CHECK (user_id = project.current_user_id());


-- Access for the app's database roles (same as the other tables)
GRANT ALL ON TABLE project.ai_conversations TO project_user;
GRANT ALL ON TABLE project.ai_conversations TO project_system;
GRANT ALL ON TABLE project.ai_messages TO project_user;
GRANT ALL ON TABLE project.ai_messages TO project_system;
GRANT ALL ON TABLE project.ai_usage TO project_user;
GRANT ALL ON TABLE project.ai_usage TO project_system;
CREATE POLICY project_system_all ON project.ai_conversations TO project_system USING (true) WITH CHECK (true);
CREATE POLICY project_system_all ON project.ai_messages TO project_system USING (true) WITH CHECK (true);
CREATE POLICY project_system_all ON project.ai_usage TO project_system USING (true) WITH CHECK (true);
