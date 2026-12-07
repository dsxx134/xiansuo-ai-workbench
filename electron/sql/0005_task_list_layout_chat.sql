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