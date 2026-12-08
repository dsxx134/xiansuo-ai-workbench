ALTER TABLE public.workbench_results ADD COLUMN IF NOT EXISTS step_id text NOT NULL DEFAULT '';
CREATE OR REPLACE FUNCTION public.apply_workbench_task(p_id uuid, p_revision integer, p_state jsonb, p_action text, p_results jsonb DEFAULT '[]'::jsonb)
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY INVOKER
 SET search_path TO 'public'
AS $function$
DECLARE next_revision integer; item jsonb;
BEGIN
 UPDATE public.workbench_tasks SET state=p_state,revision=revision+1,updated_at=now() WHERE id=p_id AND owner_id=(select auth.uid()) AND revision=p_revision RETURNING revision INTO next_revision;
 IF next_revision IS NULL THEN RAISE EXCEPTION '任务已在其他页面变化，请刷新后重试'; END IF;
 INSERT INTO public.workbench_events(task_id,action,detail) VALUES(p_id,p_action,coalesce(p_state->'activity'->0->>'text',''));
 DELETE FROM public.workbench_results r WHERE r.task_id=p_id AND r.step_id<>'' AND r.step_id IN (SELECT DISTINCT value->>'step_id' FROM jsonb_array_elements(p_results) WHERE coalesce(value->>'step_id','')<>'');
 FOR item IN SELECT value FROM jsonb_array_elements(p_results) LOOP
  INSERT INTO public.workbench_results(task_id,title,business,kind,summary,content,sample,material_id,step_id)
  VALUES(p_id,item->>'title',coalesce(item->>'business','其他'),coalesce(item->>'kind','文档'),coalesce(item->>'summary',''),coalesce(item->>'content',''),coalesce((item->>'sample')::boolean,false),
   (SELECT m.id FROM public.workbench_materials m WHERE m.id=nullif(item->>'material_id','')::uuid),coalesce(item->>'step_id',''));
 END LOOP;
 RETURN next_revision;
END $function$;