CREATE INDEX events_task_owner ON public.workbench_events(task_id,owner_id);
CREATE INDEX versions_playbook_owner ON public.workbench_versions(playbook_id,owner_id);