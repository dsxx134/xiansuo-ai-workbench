ALTER TABLE public.workbench_memories
  ADD COLUMN target text NOT NULL DEFAULT 'preference',
  ADD COLUMN target_ref text NOT NULL DEFAULT '',
  ADD COLUMN task_id uuid,
  ADD COLUMN said text NOT NULL DEFAULT '';
ALTER TABLE public.workbench_memories ADD CONSTRAINT workbench_memories_target_check CHECK (target IN ('preference', 'sop', 'knowledge', 'skill'));
ALTER TABLE public.workbench_memories ADD CONSTRAINT workbench_memories_said_len CHECK (char_length(said) <= 2000 AND char_length(target_ref) <= 300);
ALTER TABLE public.workbench_memories DROP CONSTRAINT IF EXISTS workbench_memories_source_check;
ALTER TABLE public.workbench_memories ADD CONSTRAINT workbench_memories_source_check CHECK (source IN ('ai_weekly', 'manual', 'task_tune', 'chat'));
CREATE INDEX workbench_memories_task_idx ON public.workbench_memories (owner_id, task_id) WHERE task_id IS NOT NULL;