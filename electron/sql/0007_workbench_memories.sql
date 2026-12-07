CREATE TABLE public.workbench_memories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid(),
  playbook_id uuid REFERENCES public.workbench_playbooks(id) ON DELETE SET NULL,
  playbook_title text NOT NULL DEFAULT '',
  step_id text NOT NULL DEFAULT '',
  step_title text NOT NULL DEFAULT '',
  category text NOT NULL DEFAULT '表达语气',
  rule text NOT NULL,
  rationale text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'adopted', 'dismissed')),
  enabled boolean NOT NULL DEFAULT true,
  source text NOT NULL DEFAULT 'ai_weekly' CHECK (source IN ('ai_weekly', 'manual')),
  evidence_count integer NOT NULL DEFAULT 1,
  evidence jsonb NOT NULL DEFAULT '[]'::jsonb,
  window_days integer NOT NULL DEFAULT 7,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);

CREATE INDEX workbench_memories_owner_status_idx ON public.workbench_memories(owner_id, status, updated_at DESC);
CREATE INDEX workbench_memories_playbook_idx ON public.workbench_memories(owner_id, playbook_id) WHERE playbook_id IS NOT NULL;

ALTER TABLE public.workbench_memories ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_memories ON public.workbench_memories FOR ALL TO authenticated
  USING (owner_id = (select auth.uid()))
  WITH CHECK (owner_id = (select auth.uid()));

REVOKE ALL ON public.workbench_memories FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workbench_memories TO authenticated, service_role;

CREATE OR REPLACE FUNCTION public.wipe_workbench_data() RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE me uuid := (select auth.uid()); n integer;
BEGIN
 IF me IS NULL THEN RAISE EXCEPTION '请先登录'; END IF;
 DELETE FROM public.workbench_settings WHERE owner_id=me;
 DELETE FROM public.workbench_memories WHERE owner_id=me;
 DELETE FROM public.workbench_tasks WHERE owner_id=me;
 GET DIAGNOSTICS n = ROW_COUNT;
 DELETE FROM public.workbench_results WHERE owner_id=me;
 DELETE FROM public.workbench_playbooks WHERE owner_id=me;
 DELETE FROM public.workbench_materials WHERE owner_id=me;
 DELETE FROM public.workbench_rewrites WHERE owner_id=me;
 DELETE FROM public.workbench_chat_messages WHERE owner_id=me;
 DELETE FROM public.workbench_task_layout_backups WHERE owner_id=me;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.wipe_workbench_data() FROM public,anon;
GRANT EXECUTE ON FUNCTION public.wipe_workbench_data() TO authenticated,service_role;
