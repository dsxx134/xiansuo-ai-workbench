CREATE TABLE public.workbench_skills (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid(),
  name text NOT NULL,
  description text NOT NULL DEFAULT '',
  content text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workbench_skills_name_len CHECK (char_length(name) BETWEEN 1 AND 120),
  CONSTRAINT workbench_skills_description_len CHECK (char_length(description) <= 300),
  CONSTRAINT workbench_skills_content_len CHECK (char_length(content) BETWEEN 1 AND 262144)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workbench_skills TO authenticated;
GRANT ALL ON public.workbench_skills TO service_role;
ALTER TABLE public.workbench_skills ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_skills ON public.workbench_skills FOR ALL TO authenticated
  USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()));
CREATE INDEX workbench_skills_owner_idx ON public.workbench_skills (owner_id, created_at DESC);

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
 DELETE FROM public.workbench_skills WHERE owner_id=me;
 RETURN n;
END $$;
REVOKE ALL ON FUNCTION public.wipe_workbench_data() FROM public,anon;
GRANT EXECUTE ON FUNCTION public.wipe_workbench_data() TO authenticated,service_role;