CREATE TABLE public.workbench_remarks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL DEFAULT auth.uid(),
  task_id uuid NOT NULL,
  step_id text NOT NULL DEFAULT '',
  step_title text NOT NULL DEFAULT '',
  kind text NOT NULL,
  said text NOT NULL,
  asked text NOT NULL DEFAULT '',
  about jsonb NOT NULL DEFAULT '{}'::jsonb,
  parent_id uuid,
  status text NOT NULL DEFAULT 'raw',
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT workbench_remarks_kind_check CHECK (kind IN ('answer', 'supplement', 'redo', 'input', 'edit', 'chat')),
  CONSTRAINT workbench_remarks_status_check CHECK (status IN ('raw', 'sorted', 'once')),
  CONSTRAINT workbench_remarks_len CHECK (char_length(said) BETWEEN 1 AND 2000 AND char_length(asked) <= 600 AND char_length(step_id) <= 120 AND char_length(step_title) <= 200),
  CONSTRAINT workbench_remarks_task_fkey FOREIGN KEY (task_id, owner_id) REFERENCES public.workbench_tasks(id, owner_id) ON DELETE CASCADE
);
GRANT SELECT, INSERT, UPDATE, DELETE ON public.workbench_remarks TO authenticated;
GRANT ALL ON public.workbench_remarks TO service_role;
ALTER TABLE public.workbench_remarks ENABLE ROW LEVEL SECURITY;
CREATE POLICY owner_remarks ON public.workbench_remarks FOR ALL TO authenticated
  USING (owner_id = (SELECT auth.uid())) WITH CHECK (owner_id = (SELECT auth.uid()));
CREATE INDEX workbench_remarks_task_idx ON public.workbench_remarks (owner_id, task_id, created_at);
CREATE INDEX workbench_remarks_kind_idx ON public.workbench_remarks (owner_id, kind, created_at DESC);
ALTER TABLE public.workbench_memories ADD COLUMN remark_id uuid;
ALTER TABLE public.workbench_memories DROP CONSTRAINT IF EXISTS workbench_memories_source_check;
ALTER TABLE public.workbench_memories ADD CONSTRAINT workbench_memories_source_check CHECK (source IN ('ai_weekly', 'manual', 'task_tune', 'chat', 'task_step'));