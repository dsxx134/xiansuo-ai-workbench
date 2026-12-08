CREATE INDEX events_task_owner ON public.workbench_events(task_id,owner_id);
CREATE INDEX versions_playbook_owner ON public.workbench_versions(playbook_id,owner_id);
CREATE TABLE public.workbench_materials(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id uuid NOT NULL DEFAULT auth.uid(),
 kind text NOT NULL DEFAULT 'business' CHECK (kind IN ('business','client')),
 category text NOT NULL DEFAULT '',
 title text NOT NULL,
 content text NOT NULL DEFAULT '',
 alias text NOT NULL DEFAULT '',
 real_name text NOT NULL DEFAULT '',
 source text NOT NULL DEFAULT '',
 raw jsonb,
 created_at timestamptz NOT NULL DEFAULT now(),
 updated_at timestamptz NOT NULL DEFAULT now(),
 UNIQUE(id,owner_id)
);
GRANT SELECT,INSERT,UPDATE,DELETE ON public.workbench_materials TO authenticated;
GRANT ALL ON public.workbench_materials TO service_role;
ALTER TABLE public.workbench_materials ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_materials ON public.workbench_materials FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX materials_owner ON public.workbench_materials(owner_id,created_at desc);

ALTER TABLE public.workbench_results ADD COLUMN material_id uuid;
ALTER TABLE public.workbench_results ADD CONSTRAINT workbench_results_material_fkey FOREIGN KEY(material_id,owner_id) REFERENCES public.workbench_materials(id,owner_id) ON DELETE SET NULL (material_id);
CREATE INDEX results_material_owner ON public.workbench_results(material_id,owner_id);

ALTER TABLE public.workbench_settings ADD COLUMN demo_mode boolean NOT NULL DEFAULT false;

CREATE OR REPLACE FUNCTION public.apply_workbench_task(p_id uuid,p_revision integer,p_state jsonb,p_action text,p_results jsonb DEFAULT '[]') RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE next_revision integer; item jsonb;
BEGIN
 UPDATE public.workbench_tasks SET state=p_state,revision=revision+1,updated_at=now() WHERE id=p_id AND owner_id=(select auth.uid()) AND revision=p_revision RETURNING revision INTO next_revision;
 IF next_revision IS NULL THEN RAISE EXCEPTION '任务已在其他页面变化，请刷新后重试'; END IF;
 INSERT INTO public.workbench_events(task_id,action,detail) VALUES(p_id,p_action,coalesce(p_state->'activity'->0->>'text',''));
 FOR item IN SELECT value FROM jsonb_array_elements(p_results) LOOP
  INSERT INTO public.workbench_results(task_id,title,business,kind,summary,content,sample,material_id)
  VALUES(p_id,item->>'title',coalesce(item->>'business','其他'),coalesce(item->>'kind','文档'),coalesce(item->>'summary',''),coalesce(item->>'content',''),coalesce((item->>'sample')::boolean,false),
   (SELECT m.id FROM public.workbench_materials m WHERE m.id=nullif(item->>'material_id','')::uuid));
 END LOOP;
 RETURN next_revision;
END $$;

ALTER TABLE public.workbench_materials DROP CONSTRAINT workbench_materials_kind_check;
ALTER TABLE public.workbench_materials ADD CONSTRAINT workbench_materials_kind_check CHECK (kind = ANY (ARRAY['business'::text, 'client'::text, 'knowledge'::text]));
ALTER TABLE public.workbench_materials ADD COLUMN path text NOT NULL DEFAULT '', ADD COLUMN proposed_category text;
ALTER TABLE public.workbench_playbooks ADD COLUMN status text NOT NULL DEFAULT 'trial' CHECK (status IN ('trial','fixed')), ADD COLUMN purpose text NOT NULL DEFAULT '';
ALTER TABLE public.workbench_settings ADD COLUMN kb jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE OR REPLACE FUNCTION public.publish_workbench_version(p_id uuid, p_revision integer, p_steps jsonb, p_note text)
 RETURNS integer
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
DECLARE v integer;
BEGIN
 PERFORM 1 FROM public.workbench_playbooks WHERE id=p_id AND owner_id=(select auth.uid()) AND revision=p_revision FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION 'SOP 已变化，请刷新后重试'; END IF;
 SELECT coalesce(max(version),0)+1 INTO v FROM public.workbench_versions WHERE playbook_id=p_id;
 INSERT INTO public.workbench_versions(playbook_id,version,steps,change_note) VALUES(p_id,v,p_steps,p_note);
 UPDATE public.workbench_playbooks SET current_version=v,revision=revision+1,status='trial' WHERE id=p_id;
 RETURN v;
END $function$;