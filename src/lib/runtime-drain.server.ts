// 进程内运行中任务/模型流登记表与优雅排空状态（供发版切换脚本 /api/internal/drain 查询并等待在途工作完成）。
let draining = false;
let activeCount = 0;
const activeLabels = new Map<number, string>();
let seq = 0;

export function isDraining(): boolean {
  return draining;
}

export function beginDrain(): { draining: boolean; activeCount: number; labels: string[] } {
  draining = true;
  return getDrainStatus();
}

export function resetDrainForTest(): void {
  draining = false;
  activeCount = 0;
  activeLabels.clear();
}

export function getDrainStatus(): { draining: boolean; activeCount: number; labels: string[] } {
  return {
    draining,
    activeCount,
    labels: [...activeLabels.values()].slice(0, 20),
  };
}

export async function trackInFlight<T>(label: string, work: () => Promise<T>): Promise<T> {
  const id = ++seq;
  activeCount += 1;
  activeLabels.set(id, label);
  try {
    return await work();
  } finally {
    activeLabels.delete(id);
    activeCount = Math.max(0, activeCount - 1);
  }
}
