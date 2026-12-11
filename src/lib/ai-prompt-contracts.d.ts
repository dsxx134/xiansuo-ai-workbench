export declare const MAX_STEP_QUESTIONS: 3;

export declare const CONTRACT_PRESET_CATEGORIES: readonly [
  '我的业务',
  '客户资料',
  '内容素材',
  '成交话术',
  '案例',
  '流程方法',
];

export declare const CONTRACT_MEMORY_CATEGORIES: readonly [
  '表达语气',
  '结构节奏',
  '禁词避坑',
  '配图排版',
  '口径边界',
  '其他',
];

export declare const GUARD: string;
export declare const SKILL_REFERENCE_PATH_DECLARATION: string;
export declare const GOAL_LOOP_EXECUTION_PROTOCOL: string;
export declare const BLOCKER_TRIAGE_PROTOCOL: string;
export declare const STEP_RULES: string;
export declare const PLACING: string;
export declare const UNDERSTAND_SYSTEM_PROMPT: string;
export declare const STEP_SYSTEM_PROMPT: string;
export declare const STEP_QUESTION_PRECHECK_NOTE: string;
export declare const TUNE_RULES: string;

export declare function buildUnderstandSystemPrompt(opts?: { fixed?: boolean }): string;

export declare function truncateJsonLeaves(value: unknown, maxChars?: number): string;
