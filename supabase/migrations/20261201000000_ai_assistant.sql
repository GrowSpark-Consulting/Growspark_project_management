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

CREATE TABLE IF NOT EXISTS public.ai_conversations (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  title      text NOT NULL DEFAULT 'New conversation',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ai_conversations_user_idx ON public.ai_conversations (user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS public.ai_messages (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id uuid NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
  role            text NOT NULL,
  content         text NOT NULL,
  metadata        jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_messages_role_check CHECK (role IN ('user', 'assistant'))
);
CREATE INDEX IF NOT EXISTS ai_messages_conversation_idx ON public.ai_messages (conversation_id, created_at);

CREATE TABLE IF NOT EXISTS public.ai_usage (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES public.user_profiles(id) ON DELETE CASCADE,
  conversation_id uuid REFERENCES public.ai_conversations(id) ON DELETE SET NULL,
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
CREATE INDEX IF NOT EXISTS ai_usage_user_day_idx ON public.ai_usage (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS ai_usage_created_idx ON public.ai_usage (created_at DESC);

ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_usage ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_conversations_own ON public.ai_conversations;
CREATE POLICY ai_conversations_own ON public.ai_conversations
  FOR ALL USING (user_id = auth.uid()) WITH CHECK (user_id = auth.uid());

DROP POLICY IF EXISTS ai_messages_own ON public.ai_messages;
CREATE POLICY ai_messages_own ON public.ai_messages
  FOR ALL USING (EXISTS (SELECT 1 FROM public.ai_conversations c WHERE c.id = conversation_id AND c.user_id = auth.uid()))
  WITH CHECK (EXISTS (SELECT 1 FROM public.ai_conversations c WHERE c.id = conversation_id AND c.user_id = auth.uid()));

DROP POLICY IF EXISTS ai_usage_select ON public.ai_usage;
CREATE POLICY ai_usage_select ON public.ai_usage
  FOR SELECT USING (user_id = auth.uid() OR public.user_is_superadmin());
DROP POLICY IF EXISTS ai_usage_insert ON public.ai_usage;
CREATE POLICY ai_usage_insert ON public.ai_usage
  FOR INSERT WITH CHECK (user_id = auth.uid());

REVOKE ALL ON public.ai_conversations FROM anon;
REVOKE ALL ON public.ai_messages FROM anon;
REVOKE ALL ON public.ai_usage FROM anon;
