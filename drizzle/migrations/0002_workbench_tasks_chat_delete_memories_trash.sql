ALTER TABLE public.workbench_tasks
  ADD COLUMN project text NOT NULL DEFAULT '',
  ADD COLUMN priority text NOT NULL DEFAULT 'medium',
  ADD COLUMN horizon text NOT NULL DEFAULT 'short';
ALTER TABLE public.workbench_tasks
  ADD CONSTRAINT workbench_tasks_priority_check CHECK (priority IN ('high','medium','low')),
  ADD CONSTRAINT workbench_tasks_horizon_check CHECK (horizon IN ('short','long')),
  ADD CONSTRAINT workbench_tasks_project_len CHECK (char_length(project) <= 40);

CREATE TABLE public.workbench_task_layout_backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid(),
  reason text NOT NULL DEFAULT '',
  snapshot jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, DELETE ON public.workbench_task_layout_backups TO authenticated;
GRANT ALL ON public.workbench_task_layout_backups TO service_role;
ALTER TABLE public.workbench_task_layout_backups ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_layout_backups ON public.workbench_task_layout_backups FOR ALL TO authenticated
  USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()));
CREATE INDEX workbench_task_layout_backups_owner_idx ON public.workbench_task_layout_backups (owner_id, created_at DESC);

CREATE TABLE public.workbench_chat_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid(),
  surface text NOT NULL,
  role text NOT NULL,
  content text NOT NULL,
  suggestions jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workbench_chat_surface_check CHECK (surface IN ('home','tasks','sop','knowledge')),
  CONSTRAINT workbench_chat_role_check CHECK (role IN ('user','ai'))
);
GRANT SELECT, INSERT, DELETE ON public.workbench_chat_messages TO authenticated;
GRANT ALL ON public.workbench_chat_messages TO service_role;
ALTER TABLE public.workbench_chat_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_chat_messages ON public.workbench_chat_messages FOR ALL TO authenticated
  USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()));
CREATE INDEX workbench_chat_messages_owner_idx ON public.workbench_chat_messages (owner_id, created_at DESC);

ALTER TABLE public.workbench_results DROP CONSTRAINT workbench_results_task_id_owner_id_fkey;
ALTER TABLE public.workbench_results ADD CONSTRAINT workbench_results_task_id_owner_id_fkey FOREIGN KEY(task_id,owner_id) REFERENCES public.workbench_tasks(id,owner_id) ON DELETE CASCADE;
ALTER TABLE public.workbench_materials ADD COLUMN task_id uuid;
CREATE INDEX workbench_materials_task_id_idx ON public.workbench_materials(task_id) WHERE task_id IS NOT NULL;

CREATE FUNCTION public.delete_workbench_tasks(p_ids uuid[], p_with_files boolean DEFAULT false) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE n integer;
BEGIN
 IF p_with_files THEN
  DELETE FROM public.workbench_materials WHERE owner_id=(select auth.uid()) AND kind='knowledge' AND task_id = ANY(p_ids);
 END IF;
 UPDATE public.workbench_settings SET last_task_id=NULL WHERE owner_id=(select auth.uid()) AND last_task_id = ANY(p_ids);
 DELETE FROM public.workbench_tasks WHERE owner_id=(select auth.uid()) AND id = ANY(p_ids);
 GET DIAGNOSTICS n = ROW_COUNT;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.delete_workbench_tasks(uuid[],boolean) FROM public,anon; GRANT EXECUTE ON FUNCTION public.delete_workbench_tasks(uuid[],boolean) TO authenticated,service_role;

CREATE FUNCTION public.delete_workbench_result(p_id uuid, p_task_id uuid DEFAULT NULL, p_revision integer DEFAULT 0, p_state jsonb DEFAULT NULL) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE next_revision integer := 0; gone integer;
BEGIN
 IF p_task_id IS NOT NULL AND p_state IS NOT NULL THEN
  UPDATE public.workbench_tasks SET state=p_state,revision=revision+1,updated_at=now() WHERE id=p_task_id AND owner_id=(select auth.uid()) AND revision=p_revision RETURNING revision INTO next_revision;
  IF next_revision IS NULL THEN RAISE EXCEPTION '这件事已在其他页面变化，请刷新后重试'; END IF;
  INSERT INTO public.workbench_events(task_id,action,detail) VALUES(p_task_id,'delete_result','删除了一份成果');
 END IF;
 DELETE FROM public.workbench_results WHERE id=p_id AND owner_id=(select auth.uid());
 GET DIAGNOSTICS gone = ROW_COUNT;
 IF gone = 0 THEN RAISE EXCEPTION '没找到这份成果'; END IF;
 RETURN next_revision;
END $$;
REVOKE ALL ON FUNCTION public.delete_workbench_result(uuid,uuid,integer,jsonb) FROM public,anon; GRANT EXECUTE ON FUNCTION public.delete_workbench_result(uuid,uuid,integer,jsonb) TO authenticated,service_role;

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
REVOKE ALL ON public.workbench_memories FROM anon, PUBLIC;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workbench_memories TO authenticated, service_role;
ALTER TABLE public.workbench_memories ENABLE ROW LEVEL SECURITY;
CREATE POLICY own_memories ON public.workbench_memories FOR ALL TO authenticated
  USING (owner_id = (select auth.uid()))
  WITH CHECK (owner_id = (select auth.uid()));
CREATE INDEX workbench_memories_owner_status_idx ON public.workbench_memories(owner_id, status, updated_at DESC);
CREATE INDEX workbench_memories_playbook_idx ON public.workbench_memories(owner_id, playbook_id) WHERE playbook_id IS NOT NULL;
CREATE INDEX workbench_memories_playbook_fk_idx ON public.workbench_memories(playbook_id);

CREATE FUNCTION public.wipe_workbench_data() RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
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

ALTER TABLE public.workbench_materials ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS workbench_materials_owner_path_idx
  ON public.workbench_materials (owner_id, path)
  WHERE path <> '' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS workbench_materials_owner_deleted_idx
  ON public.workbench_materials (owner_id, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;