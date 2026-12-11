// 目标优先与自主循环（Goal + Loop）纯规则与深度模块（零 I/O，前后端共用）：
// 统一定义：
// 1. Skill 四段式「目标 / 验收标准 / 红线禁区 / 参考路径（可选）」骨架与僵化流程识别；
// 2. SOP 过细伪步骤链（连续 3+ 个无人工决策断点的 AI 微操步骤）诊断与合并建议；
// 3. 三级阻塞分流协议（L1 路径受阻自绕路 / L2 质量未达标自检返工 / L3 真阻塞停下找机主）与假阻塞拦截；
// 4. 步骤验收标准（Rubric）轻量覆盖度自检。
import type { StepExecutionStyle, WorkflowStep } from './workbench-engine';

export type { StepExecutionStyle as ExecutionStyle };
export const BLOCKER_TIERS = ['path_blocked', 'quality_gap', 'true_blocker'] as const;
export type BlockerTier = (typeof BLOCKER_TIERS)[number];

export const REFERENCE_PATH_NOTICE =
  '> 说明：以下执行步骤仅为可供参考的默认路径，不是必须死守的唯一流水线。只要守住安全红线与验收标准，遇到单个工具报错、资料未挂载或路径不通时，请优先自行组合其他只读工具、知识库检索或替代方案完成目标，切勿把单个环节受阻当成任务阻塞。';

export const SKILL_GOAL_LOOP_TEMPLATE = `# <Skill 名称（去日期去人名，描述一类可复用能力）>

## 1. 目标（Goal）
用 1–2 句大白话写清：这个 Skill 最终要交付什么可用成品、帮老板或客户解决什么问题。

## 2. 验收标准（Rubric）
- 首行直出可用成品，不堆砌报告壳或套话开场
- 所有价格、时间、案例与口径均有知识库或已确认事实依据，不编造
- 交付前自行复核 1 遍：是否存在遗漏、重复复读或不必要的【待补充】

## 3. 红线禁区（不可绕过）
- 严禁未经机主确认对外发布、联系客户或产生资金支出
- 严禁编造数据、效果承诺或客户评价

## 4. 参考路径（可选，遇阻可绕路）
${REFERENCE_PATH_NOTICE}
1. 先按目标自主检索知识库与已有口径
2. 形成初稿后对照第 2 节验收标准自检并修正，达标后再交付
`;

export function effectiveExecutionStyle(step: Pick<WorkflowStep, 'executionStyle'>): StepExecutionStyle {
  return step.executionStyle === 'strict_checklist' ? 'strict_checklist' : 'goal_loop';
}

export function effectiveStepGoal(step: Pick<WorkflowStep, 'title' | 'detail' | 'goal'>): string {
  const explicit = (step.goal ?? '').trim();
  if (explicit) return explicit;
  const firstSentence = (step.detail ?? '')
    .trim()
    .split(/[。\n!?！？]/)[0]
    ?.trim();
  return firstSentence ? `${step.title.trim()}：${firstSentence}` : step.title.trim();
}

export interface SkillStructureAnalysis {
  hasGoalSection: boolean;
  hasAcceptanceSection: boolean;
  hasRedlinesSection: boolean;
  hasReferencePathNotice: boolean;
  proceduralStepCount: number;
  isRigidPipeline: boolean;
  reasons: string[];
}

const GOAL_HEADING_RE = /(?:^|\n)\s*(?:#{1,4}\s*)?(?:\d+[.、]\s*)?(?:目标|终态目标|任务目标|Goal|交付目标|目的|要达成)/i;
const ACCEPTANCE_HEADING_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*)?(?:\d+[.、]\s*)?(?:验收|合格标准|质量标准|自检|Rubric|交付标准|检查清单|Checklist)/i;
const REDLINES_HEADING_RE =
  /(?:^|\n)\s*(?:#{1,4}\s*)?(?:\d+[.、]\s*)?(?:红线|禁区|禁止|约束|边界|Redline|绝不|不可)/i;
const REFERENCE_PATH_RE =
  /(?:仅供参考|参考路径|可选路径|自行探索|自行绕路|备选方案|替代方案|不是唯一|非强制流水线|自主选择|reference\s*path|fallback)/i;
const PROCEDURAL_LINE_RE =
  /^\s*(?:(?:第\s*[一二三四五六七八九十\d]+\s*步)|(?:Step\s*\d+)|(?:\d+[.、)]\s*(?:先|再|然后|接着|调用|运行|打开|点击|执行|读取|写入|保存|抓取|请求)))/i;
const RIGID_LOCK_PHRASE_RE =
  /(?:严格按照以下步骤|必须按顺序执行|缺一不可|任一步失败即终止|依次执行以下|严禁跳过任何步骤)/;

export function analyzeSkillStructure(content: string): SkillStructureAnalysis {
  const text = (content ?? '').trim();
  if (!text) {
    return {
      hasGoalSection: false,
      hasAcceptanceSection: false,
      hasRedlinesSection: false,
      hasReferencePathNotice: false,
      proceduralStepCount: 0,
      isRigidPipeline: false,
      reasons: [],
    };
  }

  const lines = text.split(/\r?\n/);
  const hasGoalSection = GOAL_HEADING_RE.test(text);
  const hasAcceptanceSection = ACCEPTANCE_HEADING_RE.test(text);
  const hasRedlinesSection = REDLINES_HEADING_RE.test(text);
  const hasReferencePathNotice = REFERENCE_PATH_RE.test(text);

  let proceduralStepCount = 0;
  for (const line of lines) {
    if (PROCEDURAL_LINE_RE.test(line)) proceduralStepCount += 1;
  }
  const hasRigidLockPhrase = RIGID_LOCK_PHRASE_RE.test(text);

  const reasons: string[] = [];
  if (hasRigidLockPhrase && !hasReferencePathNotice) {
    reasons.push('正文写死了强顺序执行口吻，缺少「仅供参考、遇阻可自主绕路」说明');
  }
  if (proceduralStepCount >= 4 && !hasReferencePathNotice) {
    reasons.push(`包含 ${proceduralStepCount} 条顺序微操步骤却未声明「仅为参考路径」，模型遇单点报错易误判阻塞`);
  }
  if (proceduralStepCount >= 4 && !hasGoalSection && !hasAcceptanceSection) {
    reasons.push('只罗列执行动作，缺少清晰的「目标（Goal）」与「验收标准（Rubric）」');
  }

  const isRigidPipeline = reasons.length > 0;
  return {
    hasGoalSection,
    hasAcceptanceSection,
    hasRedlinesSection,
    hasReferencePathNotice,
    proceduralStepCount,
    isRigidPipeline,
    reasons,
  };
}

export interface RigidSkillIssue {
  id: string;
  name: string;
  proceduralStepCount: number;
  missingGoal: boolean;
  missingAcceptance: boolean;
  missingReferenceNotice: boolean;
  reasons: string[];
}

export function detectRigidSkillIssues(
  skills: readonly { id: string; name: string; content?: string | null | undefined }[],
): RigidSkillIssue[] {
  const out: RigidSkillIssue[] = [];
  for (const sk of skills) {
    const content = (sk.content ?? '').trim();
    if (!content) continue;
    const analysis = analyzeSkillStructure(content);
    if (!analysis.isRigidPipeline) continue;
    out.push({
      id: sk.id,
      name: sk.name,
      proceduralStepCount: analysis.proceduralStepCount,
      missingGoal: !analysis.hasGoalSection,
      missingAcceptance: !analysis.hasAcceptanceSection,
      missingReferenceNotice: !analysis.hasReferencePathNotice,
      reasons: analysis.reasons,
    });
  }
  return out;
}

export interface OverfragmentedSopIssue {
  id: string;
  title: string;
  totalSteps: number;
  chainStepTitles: string[];
  chainLength: number;
  reason: string;
  suggestedAction: string;
}

/**
 * 识别「过细伪步骤 SOP」：
 * 连续出现 >= 3 个中间不需要机主拍板（requiresConfirmation=false）、无开始前人工提问（ask=''）、
 * 非危险步（kind='work'）且未挂载子任务扇出（!fanOut?.enabled）与严格清单模式的 AI 步。
 * 这些本应合并为 1 个粗颗粒 Goal + 自检 Loop，减少上下文割裂与无效编排。
 */
export function detectOverfragmentedSopChains(
  playbooks: readonly {
    id: string;
    title: string;
    steps: readonly WorkflowStep[];
    isSystemDefault?: boolean | undefined;
  }[],
): OverfragmentedSopIssue[] {
  const out: OverfragmentedSopIssue[] = [];
  for (const pb of playbooks) {
    if (pb.isSystemDefault) continue;
    const steps = pb.steps ?? [];
    if (steps.length < 3) continue;

    let bestChain: WorkflowStep[] = [];
    let current: WorkflowStep[] = [];

    const flush = () => {
      if (current.length > bestChain.length) bestChain = [...current];
      current = [];
    };

    for (const s of steps) {
      const isMicroAutoWork =
        s.kind === 'work' &&
        !s.requiresConfirmation &&
        !(s.ask ?? '').trim() &&
        !s.fanOut?.enabled &&
        s.executionStyle !== 'strict_checklist';
      if (isMicroAutoWork) {
        current.push(s);
      } else {
        flush();
      }
    }
    flush();

    if (bestChain.length >= 3) {
      const names = bestChain.map((s) => s.title.trim() || s.id);
      out.push({
        id: pb.id,
        title: pb.title,
        totalSteps: steps.length,
        chainStepTitles: names,
        chainLength: bestChain.length,
        reason: `连续 ${bestChain.length} 步（「${names.slice(0, 3).join(' → ')}${names.length > 3 ? '…' : ''}」）中间均无需机主拍板或补资料，属于可合并的 AI 微操链`,
        suggestedAction: '把连续无人工决策点的 AI 步合并为 1 个带验收标准的目标步骤，交给 AI 在单步内自主循环完成',
      });
    }
  }
  return out;
}

export interface BlockerReportInput {
  message: string;
  blockerTier?: BlockerTier | undefined;
  attemptedPaths?: readonly string[] | undefined;
}

export interface BlockerTriageDecision {
  tier: BlockerTier;
  isFalseBlocker: boolean;
  allowPause: boolean;
  reason: string;
  bypassSuggestion: string;
}

const SINGLE_PATH_TOOL_ERROR_RE =
  /(?:command\s+(?:not\s+found|exited|failed)|exit\s+code\s+\d+|ENOENT|ECONNREFUSED|ETIMEDOUT|timeout|超时|命令(?:报错|失败|不存在)|脚本(?:失败|报错)|接口(?:报错|超时|不可用|失败)|没挂载资料|未挂载资料|找不到文件|未找到对应资料|单路抓取失败|MCP\s*(?:失败|报错|超时))/i;

const TRUE_HUMAN_GATE_RE =
  /(?:对外发布|联系客户|花钱|付款|报价拍板|机主拍板|老板确认|权限未授权|登录过期|需要扫码|验证码|账号未登录|商业决策|无法确定方向|知识库.*冲突|未授权)/i;

/**
 * 三级阻塞分流判定：
 * - L1 path_blocked：单工具/单路采集报错或未挂载资料且未尝试备选路径 -> 判定为假阻塞，建议改用备选原子能力绕路；
 * - L2 quality_gap：草稿尚未达到验收标准 -> 应在单步内先自检返工；
 * - L3 true_blocker：触及人类红线/授权登录，或已尝试 >= 2 条路径仍缺核心经营事实 -> 允许暂停交由机主处理。
 */
export function classifyBlockerReport(input: BlockerReportInput): BlockerTriageDecision {
  const msg = (input.message ?? '').trim();
  const attempted = (input.attemptedPaths ?? []).map((x) => x.trim()).filter(Boolean);

  if (input.blockerTier === 'path_blocked') {
    return {
      tier: 'path_blocked',
      isFalseBlocker: true,
      allowPause: false,
      reason: '单条工具或采集路径受阻属于 L1 路径异常，不应直接中断任务',
      bypassSuggestion:
        '请先调用 list_capabilities 查看备选只读能力（如全库 search_knowledge、本地文件读取或替代采集源）自行绕路；仅当所有可用路径均走不通时再上报 true_blocker 并附 attempted_paths。',
    };
  }

  if (input.blockerTier === 'quality_gap') {
    return {
      tier: 'quality_gap',
      isFalseBlocker: true,
      allowPause: false,
      reason: '草稿未达验收标准属于 L2 质量自检闭环，应在单步内先自修',
      bypassSuggestion: '请对照本步目标与验收标准先在内部自检返工，达标后再经 submit_step_output 交稿。',
    };
  }

  if (TRUE_HUMAN_GATE_RE.test(msg)) {
    return {
      tier: 'true_blocker',
      isFalseBlocker: false,
      allowPause: true,
      reason: '涉及授权登录、人类拍板或安全红线，属于真实阻塞',
      bypassSuggestion: '',
    };
  }

  if (SINGLE_PATH_TOOL_ERROR_RE.test(msg) && attempted.length < 2) {
    return {
      tier: 'path_blocked',
      isFalseBlocker: true,
      allowPause: input.blockerTier === undefined,
      reason:
        attempted.length === 0
          ? '上报为单工具/路径报错且未记录任何备选绕路尝试（attempted_paths 为空），疑似 L1 假阻塞'
          : '仅尝试 1 条路径即报失败，疑似 L1 假阻塞',
      bypassSuggestion:
        '建议先检查全库知识（search_knowledge）或其他只读原子能力绕路；确需暂停请补充 attempted_paths 说明已尝试的备选路径。',
    };
  }

  return {
    tier: 'true_blocker',
    isFalseBlocker: false,
    allowPause: true,
    reason: attempted.length >= 2 ? `已尝试 ${attempted.length} 条路径仍无法解决，确认为 L3 真阻塞` : '确认为真实阻塞',
    bypassSuggestion: '',
  };
}

const FALSE_BLOCKER_QUESTION_RE =
  /(?:请(?:补|上传|提供|手动|手工|帮忙).*(?:关联资料|资料文件|知识库|拉数据|查一下数据|截一下图|导出)|能否(?:帮我|手动).*(?:查|拉|发一份)(?:数据|文档|表格)|系统里没挂载.*请补充)/;

export function detectFalseBlockerQuestions(questions: readonly string[]): string[] {
  const flagged: string[] = [];
  for (const q of questions) {
    const clean = (q ?? '').trim();
    if (!clean) continue;
    if (FALSE_BLOCKER_QUESTION_RE.test(clean)) {
      flagged.push(clean);
    }
  }
  return flagged;
}

export interface RubricAuditResult {
  totalCriteria: number;
  uncoveredCriteria: string[];
  coverageRatio: number;
}

const TOKEN_SPLIT_RE = /[\s,，。；;：:、（）()【】\[\]「」"'/\\|+-]+/;
const STOP_TOKENS = new Set([
  '必须',
  '需要',
  '确保',
  '包含',
  '不得',
  '严禁',
  '不能',
  '可以',
  '直接',
  '完整',
  '清晰',
  '具体',
  '内容',
  '结果',
  '产出',
  '卡片',
  '要求',
  '标准',
]);

/**
 * 轻量验收标准自检：检查每条显式 acceptance 标准中的核心关键词是否在最终产出文本里得到呼应。
 * 仅作软提示与质量遥测，绝不误杀正常业务表达。
 */
export function auditAcceptanceRubric(
  items: readonly { title?: string | undefined; body: string }[],
  acceptance: readonly string[] | undefined,
): RubricAuditResult {
  const criteria = (acceptance ?? []).map((x) => x.trim()).filter(Boolean);
  if (!criteria.length) {
    return { totalCriteria: 0, uncoveredCriteria: [], coverageRatio: 1 };
  }

  const corpus = items
    .map((it) => `${it.title ?? ''}\n${it.body ?? ''}`)
    .join('\n')
    .toLowerCase();

  const uncovered: string[] = [];
  for (const rule of criteria) {
    // 否定类/红线类规则（如「严禁编造」「不要写套话」）属于负向约束，无法靠正向关键词命中，默认视为通过
    if (/^(?:严禁|禁止|不要|不得|不可|避免|切勿|不写)/.test(rule)) continue;

    const rawTokens = rule
      .toLowerCase()
      .split(TOKEN_SPLIT_RE)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2 && !STOP_TOKENS.has(t));

    // 对连续中文短语再提取 2–4 字核心词根，避免整句长词无法子串命中
    const keywords = new Set<string>();
    for (const tok of rawTokens) {
      if (tok.length <= 6) {
        keywords.add(tok);
      } else {
        for (let i = 0; i <= tok.length - 2; i += 2) {
          const sub = tok.slice(i, i + 2);
          if (!STOP_TOKENS.has(sub)) keywords.add(sub);
        }
      }
    }

    if (keywords.size === 0) continue;
    let matched = false;
    for (const kw of keywords) {
      if (corpus.includes(kw)) {
        matched = true;
        break;
      }
    }
    if (!matched) uncovered.push(rule);
  }

  const covered = criteria.length - uncovered.length;
  return {
    totalCriteria: criteria.length,
    uncoveredCriteria: uncovered,
    coverageRatio: Number((covered / criteria.length).toFixed(4)),
  };
}
