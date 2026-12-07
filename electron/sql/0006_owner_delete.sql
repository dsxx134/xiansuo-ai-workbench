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

CREATE FUNCTION public.wipe_workbench_data() RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE me uuid := (select auth.uid()); n integer;
BEGIN
 IF me IS NULL THEN RAISE EXCEPTION '请先登录'; END IF;
 DELETE FROM public.workbench_settings WHERE owner_id=me;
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
REVOKE ALL ON FUNCTION public.wipe_workbench_data() FROM public,anon; GRANT EXECUTE ON FUNCTION public.wipe_workbench_data() TO authenticated,service_role;