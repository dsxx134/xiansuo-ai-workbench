-- 知识库回收站：删除资料/文件先进入回收站（可恢复），清空或彻底删除才真正移除。
-- 同时把按路径唯一的约束限定在未删除记录上，避免回收站里的旧文件挡住重新导入。
ALTER TABLE public.workbench_materials ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
DROP INDEX IF EXISTS public.workbench_materials_owner_path_idx;
CREATE UNIQUE INDEX IF NOT EXISTS workbench_materials_owner_path_idx
  ON public.workbench_materials (owner_id, path)
  WHERE path <> '' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS workbench_materials_owner_deleted_idx
  ON public.workbench_materials (owner_id, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;