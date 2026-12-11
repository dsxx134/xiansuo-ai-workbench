// 业务能力的统一结构：人类界面与未来的外部 AI 调用共用同一套形状。
export type TaskStatus = "draft" | "confirming" | "running" | "waiting" | "done";
export type StepStatus = "done" | "doing" | "todo";

export interface TaskStep {
  id: string;
  title: string; // 业务语言
  detail: string;
  status: StepStatus;
}

export interface Decision {
  id: string;
  title: string;
  context: string;
  options: { id: string; label: string }[];
  kind: "judgement" | "publish" | "input";
  resolved?: string;
  /** 本次决定卡显式顺带挂载的前序占位步骤 id；[] 表示不带前序老问题，缺省走旧任务兼容匹配。 */
  carriedStepIds?: string[];
}

export interface Note {
  id: string;
  day: string;
  title: string;
  hook: string;
  body: string;
  tags: string[];
  imageIdea: string;
  approved?: boolean;
}

export interface ResultItem {
  id: string;
  taskId: string;
  stepId?: string | null;
  business: string;
  title: string;
  kind: "文档" | "表格" | "内容" | "客户资料";
  createdAt: string;
  createdAtFull?: string;
  summary: string;
  content: string;
  sample: boolean;
  materialId?: string | null;
}
