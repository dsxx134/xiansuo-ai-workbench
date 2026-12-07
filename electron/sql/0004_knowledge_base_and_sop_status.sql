ALTER TABLE public.workbench_materials DROP CONSTRAINT workbench_materials_kind_check;
ALTER TABLE public.workbench_materials ADD CONSTRAINT workbench_materials_kind_check CHECK (kind = ANY (ARRAY['business'::text, 'client'::text, 'knowledge'::text]));
ALTER TABLE public.workbench_materials ADD COLUMN path text NOT NULL DEFAULT '', ADD COLUMN proposed_category text;
CREATE UNIQUE INDEX workbench_materials_owner_path_idx ON public.workbench_materials (owner_id, path) WHERE path <> '';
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