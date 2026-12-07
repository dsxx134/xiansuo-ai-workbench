CREATE TABLE public.workbench_tasks (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), owner_id uuid NOT NULL DEFAULT auth.uid(), title text NOT NULL, state jsonb NOT NULL, revision integer NOT NULL DEFAULT 0, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), UNIQUE(id,owner_id));
GRANT SELECT,INSERT,UPDATE,DELETE ON public.workbench_tasks TO authenticated; GRANT ALL ON public.workbench_tasks TO service_role;
ALTER TABLE public.workbench_tasks ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_tasks ON public.workbench_tasks FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX tasks_owner_updated ON public.workbench_tasks(owner_id,updated_at desc);
CREATE TABLE public.workbench_results(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL DEFAULT auth.uid(),task_id uuid,title text NOT NULL,business text NOT NULL DEFAULT '小红书获客',kind text NOT NULL DEFAULT '内容',summary text NOT NULL DEFAULT '',content text NOT NULL DEFAULT '',sample boolean NOT NULL DEFAULT false,created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(task_id,owner_id) REFERENCES public.workbench_tasks(id,owner_id));
GRANT SELECT,INSERT,UPDATE,DELETE ON public.workbench_results TO authenticated; GRANT ALL ON public.workbench_results TO service_role;
ALTER TABLE public.workbench_results ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_results ON public.workbench_results FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX results_owner_created ON public.workbench_results(owner_id,created_at desc); CREATE INDEX results_task ON public.workbench_results(task_id,owner_id);
CREATE TABLE public.workbench_playbooks(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL DEFAULT auth.uid(),title text NOT NULL,current_version integer NOT NULL DEFAULT 1,revision integer NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(id,owner_id));
GRANT SELECT,INSERT,UPDATE,DELETE ON public.workbench_playbooks TO authenticated; GRANT ALL ON public.workbench_playbooks TO service_role;
ALTER TABLE public.workbench_playbooks ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_playbooks ON public.workbench_playbooks FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX playbooks_owner ON public.workbench_playbooks(owner_id,created_at desc);
CREATE TABLE public.workbench_versions(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL DEFAULT auth.uid(),playbook_id uuid NOT NULL,version integer NOT NULL,steps jsonb NOT NULL,change_note text NOT NULL DEFAULT '',created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(playbook_id,version),FOREIGN KEY(playbook_id,owner_id) REFERENCES public.workbench_playbooks(id,owner_id) ON DELETE CASCADE);
GRANT SELECT,INSERT ON public.workbench_versions TO authenticated; GRANT ALL ON public.workbench_versions TO service_role;
ALTER TABLE public.workbench_versions ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_versions ON public.workbench_versions FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX versions_owner ON public.workbench_versions(owner_id); CREATE INDEX versions_playbook ON public.workbench_versions(playbook_id,version desc);
CREATE TABLE public.workbench_events(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL DEFAULT auth.uid(),task_id uuid NOT NULL,action text NOT NULL,detail text NOT NULL DEFAULT '',created_at timestamptz NOT NULL DEFAULT now(),FOREIGN KEY(task_id,owner_id) REFERENCES public.workbench_tasks(id,owner_id) ON DELETE CASCADE);
GRANT SELECT,INSERT ON public.workbench_events TO authenticated; GRANT ALL ON public.workbench_events TO service_role;
ALTER TABLE public.workbench_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_events ON public.workbench_events FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX events_owner ON public.workbench_events(owner_id,created_at desc); CREATE INDEX events_task ON public.workbench_events(task_id,created_at desc);
CREATE TABLE public.workbench_rewrites(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),owner_id uuid NOT NULL DEFAULT auth.uid(),title text NOT NULL DEFAULT '',body text NOT NULL DEFAULT '',goal text NOT NULL DEFAULT '',audience text NOT NULL DEFAULT '',tone text NOT NULL DEFAULT '真诚分享',status text NOT NULL DEFAULT 'draft',output jsonb,revision integer NOT NULL DEFAULT 0,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT,INSERT,UPDATE,DELETE ON public.workbench_rewrites TO authenticated; GRANT ALL ON public.workbench_rewrites TO service_role;
ALTER TABLE public.workbench_rewrites ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_rewrites ON public.workbench_rewrites FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE INDEX rewrites_owner ON public.workbench_rewrites(owner_id,updated_at desc);
CREATE TABLE public.workbench_settings(owner_id uuid PRIMARY KEY DEFAULT auth.uid(),last_task_id uuid,composer text NOT NULL DEFAULT '',sample_cleared boolean NOT NULL DEFAULT false,updated_at timestamptz NOT NULL DEFAULT now());
GRANT SELECT,INSERT,UPDATE,DELETE ON public.workbench_settings TO authenticated; GRANT ALL ON public.workbench_settings TO service_role;
ALTER TABLE public.workbench_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_settings ON public.workbench_settings FOR ALL TO authenticated USING(owner_id=(select auth.uid())) WITH CHECK(owner_id=(select auth.uid()));
CREATE FUNCTION public.apply_workbench_task(p_id uuid,p_revision integer,p_state jsonb,p_action text,p_results jsonb DEFAULT '[]') RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE next_revision integer; item jsonb;
BEGIN
 UPDATE public.workbench_tasks SET state=p_state,revision=revision+1,updated_at=now() WHERE id=p_id AND owner_id=(select auth.uid()) AND revision=p_revision RETURNING revision INTO next_revision;
 IF next_revision IS NULL THEN RAISE EXCEPTION '任务已在其他页面变化，请刷新后重试'; END IF;
 INSERT INTO public.workbench_events(task_id,action,detail) VALUES(p_id,p_action,coalesce(p_state->'activity'->0->>'text',''));
 FOR item IN SELECT value FROM jsonb_array_elements(p_results) LOOP
 INSERT INTO public.workbench_results(task_id,title,business,kind,summary,content,sample) VALUES(p_id,item->>'title',item->>'business',item->>'kind',item->>'summary',item->>'content',true);
 END LOOP;
 RETURN next_revision;
END $$;
REVOKE ALL ON FUNCTION public.apply_workbench_task(uuid,integer,jsonb,text,jsonb) FROM public,anon; GRANT EXECUTE ON FUNCTION public.apply_workbench_task(uuid,integer,jsonb,text,jsonb) TO authenticated,service_role;
CREATE FUNCTION public.publish_workbench_version(p_id uuid,p_revision integer,p_steps jsonb,p_note text) RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path=public AS $$
DECLARE v integer;
BEGIN
 PERFORM 1 FROM public.workbench_playbooks WHERE id=p_id AND owner_id=(select auth.uid()) AND revision=p_revision FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION '做法已变化，请刷新后重试'; END IF;
 SELECT coalesce(max(version),0)+1 INTO v FROM public.workbench_versions WHERE playbook_id=p_id;
 INSERT INTO public.workbench_versions(playbook_id,version,steps,change_note) VALUES(p_id,v,p_steps,p_note);
 UPDATE public.workbench_playbooks SET current_version=v,revision=revision+1 WHERE id=p_id;
 RETURN v;
END $$;
REVOKE ALL ON FUNCTION public.publish_workbench_version(uuid,integer,jsonb,text) FROM public,anon; GRANT EXECUTE ON FUNCTION public.publish_workbench_version(uuid,integer,jsonb,text) TO authenticated,service_role;