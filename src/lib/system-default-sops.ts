// 工作台 4 套「默认自整理 SOP」的纯定义与提示词整形工具：分别驱动 知识库 / 业务 SOP / 任务清单 右侧对话栏，以及「工作台健康自检 → 任务区按 SOP 闭环修复」。
import type { WorkflowStep } from './workbench-engine';

export type SystemSopKey = 'knowledge' | 'sop' | 'tasks' | 'audit';

export interface SystemSopDef {
  key: SystemSopKey;
  title: string;
  purpose: string;
  boardLabel: string;
  boardRoute: '/materials' | '/playbooks' | '/tasks' | '/settings';
  defaultSteps: WorkflowStep[];
}

export const SYSTEM_SOP_DEFS: readonly SystemSopDef[] = [
  {
    key: 'knowledge',
    title: '整理知识库',
    purpose: '驱动知识库右侧对话栏，按统一分类、命名、查冲突与超长拆分规矩协助机主整理资料。',
    boardLabel: '用于知识库',
    boardRoute: '/materials',
    defaultSteps: [
      {
        id: 'sys-kb-1',
        title: '优先归进预置多层目录',
        detail: '先把未分类或新同步来的资料归进「我的业务」「客户资料」「内容素材」「成交话术」「案例」「流程方法」等已有目录，最多不超过四层；只列分类方案等人点「就这么定」。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: '知识库分类调整方案',
        outputPath: '',
      },
      {
        id: 'sys-kb-2',
        title: '按统一格式起好文件名',
        detail: '检查标题是否清楚可读，严格按统一命名规范「YYYY-MM-DD｜场景｜主题」补齐真实日期与场次（杜绝「本场 / 文案一 / 初稿 / 哪天海报」等模糊指代），提议清单供人勾选确认后改名，绝不改动电脑原文件夹里的真实文件名。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: '智能命名确认清单',
        outputPath: '',
      },
      {
        id: 'sys-kb-3',
        title: '检查重复与口径冲突',
        detail: '发现同一件事在不同资料里说法对不上或内容高度重复时，指出两处原话请机主拍板「以哪份为准」或「移入回收站」，AI 绝不自己挑一边。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: '冲突与去重确认项',
        outputPath: '',
      },
      {
        id: 'sys-kb-4',
        title: '超长文件走对话式原文拆分',
        detail: '遇到超过 4 万字的微信聊天记录或长文档时，优先引导使用「对话拆分」，默认按原文行号/月份/说话人 100% 精准切片入库并保留出处。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: '拆分预览方案',
        outputPath: '',
      },
    ],
  },
  {
    key: 'sop',
    title: '整理 SOP 本身',
    purpose: '驱动业务 SOP 右侧对话栏，按查重复用、输入处理输出对齐与审定试跑规矩协助梳理流程。',
    boardLabel: '用于业务 SOP',
    boardRoute: '/playbooks',
    defaultSteps: [
      {
        id: 'sys-sop-1',
        title: '先查重与复用已有 SOP',
        detail: '收到新流程或想调整做法时，先核对机主现有「我的 SOP」里是否已有同类流程；SOP 名称必须泛化可复用（严禁带具体日期、场次或人名，单步能力直接沉淀为 Skill），优先在原 SOP 上优化出一版新的试跑版本，避免同一种事建出一堆重复流程。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: 'SOP 查重与合并建议',
        outputPath: '',
      },
      {
        id: 'sys-sop-2',
        title: '按输入-处理-输出拆清每一步',
        detail: '每一步只做一件清楚的事，写明需要读哪类资料、开始前要机主补充什么（ask）以免多余打断，以及做完要交出什么名字和归档位置的结果。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: 'SOP 步骤审定草案',
        outputPath: '',
      },
      {
        id: 'sys-sop-3',
        title: '吸收历史调优与标杆样张',
        detail: '结合「记忆与偏好」里机主确认过的正反两面做法，以及实际执行中卡壳/重做的步骤，提出精简、合并或补充前置提问的具体修改建议。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '版本微调建议',
        outputPath: '',
      },
      {
        id: 'sys-sop-4',
        title: '守住高风险确认与试跑固化门禁',
        detail: '涉及对外发布、联系客户、花钱的步骤必须保留人工确认，绝不私自绕过；修改后的版本先处于试跑中，用真实事务完整跑通后再由机主点「固化」。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '风险与试跑检查清单',
        outputPath: '',
      },
    ],
  },
  {
    key: 'tasks',
    title: '整理任务清单',
    purpose: '驱动任务清单右侧对话栏，按项目归属、优先级、长短期与母子关系协助整理待办。',
    boardLabel: '用于任务清单',
    boardRoute: '/tasks',
    defaultSteps: [
      {
        id: 'sys-tasks-1',
        title: '按项目归类并清理未归项目',
        detail: '扫描还没有归进项目的任务，结合任务名称与所挂 SOP 归到已有项目或建议合理新项目；有父子从属关系的事指出建议挂到哪条主任务下。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '项目归类重排方案',
        outputPath: '',
      },
      {
        id: 'sys-tasks-2',
        title: '按小时时段拆细排期并定优先级',
        detail: '按「09:00–23:00 活跃作息（上午 09–12 / 下午 14–18 / 晚间 19–23）」为每张原子执行卡落成对的精确小时起止（YYYY-MM-DDTHH:00），常规 1–2 小时、硬上限 ≤ 3 小时；严禁给单张执行卡笼统排 09:00–23:00 或 09:00–18:00 全天大块，超过 3 小时的事必须拆成多张小时子任务挂在 L1 母任务下，并错峰排查同日小时撞车与高/中/低优先级。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '小时排期与优先级方案',
        outputPath: '',
      },
      {
        id: 'sys-tasks-3',
        title: '按统一规范改名并清理重复旧任务',
        detail: '严格对照统一命名规范检查标题：按日任务用「MM-DD｜主题」（跨年带年份），按周任务用「MM-DD周｜主题」，长期持续任务不加日期与【阶段/长期】方括号前缀，消除「今天/昨天/明天/本周」相对时间词与多行截断；同时找出同日同主题重复旧卡（保留最新/产出最深项，先将旧母卡下活跃子任务迁挂到保留卡再归档旧卡），列出对照清单由机主确认后执行，AI 不直接删除。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '待清理或新建任务清单',
        outputPath: '',
      },
      {
        id: 'sys-tasks-4',
        title: '先提方案并保护撤销历史',
        detail: '整理结果先停在待采用方案条，机主点「就这么定」前自动做好布局快照，支持随时退回上一版排期。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '任务清单整理确认摘要',
        outputPath: '',
      },
    ],
  },
  {
    key: 'audit',
    title: '工作台健康治理与提分',
    purpose: '把工作台低分自检结果变成闭环操作链路：拆解扣分项 → 逐项给出修复意见 → 汇总统一执行清单 → 复测健康度验收提分。',
    boardLabel: '用于工作台自检',
    boardRoute: '/settings',
    defaultSteps: [
      {
        id: 'sys-audit-1',
        title: '拆解扣分项与提分优先级',
        detail: '核对本次工作台自检的当前分数、目标分数与每类问题的精确扣分，按「误报保留 / 可一键处置 / 需人工拍板」分成三组，先排除合理共存的目录或刻意保留的资产，按提分幅度从高到低排好处理顺序。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: '健康扣分拆解与提分优先级清单',
        outputPath: '',
      },
      {
        id: 'sys-audit-2',
        title: '逐项给出具体修复意见',
        detail: '针对确认要修的 SOP、Skill、知识库目录/新旧版本链与任务命名/重复旧卡，逐条写出可直接照做的修复方案（例如改归记忆偏好、单步转 Skill、SOP 去日期泛化改名、知识库按「YYYY-MM-DD｜场景｜主题」命名并将旧稿移入回收站、任务按「MM-DD｜主题 / MM-DD周｜主题」改名、保留最新任务并迁挂子任务后清理重复旧卡、释放超时锁或归档草稿），不写空话、不擅自改动真实数据。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: ['knowledge'],
        output: '文档',
        ask: '',
        outputName: '四板块逐项修复方案',
        outputPath: '',
      },
      {
        id: 'sys-audit-3',
        title: '汇总统一修复清单与安全核对',
        detail: '把机主拍板采纳的修复项整理为按顺序执行的统一操作清单，逐项标注操作入口（任务页内快捷处置 / 自检页一键按钮 / 知识库或 Skill 库手动确认）、可恢复边界（回收站软删 / 布局备份）及预计恢复分值，确保每一步都由机主本人确认生效。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '统一修复执行核对表',
        outputPath: '',
      },
      {
        id: 'sys-audit-4',
        title: '复测健康度并验收提分闭环',
        detail: '按统一清单处置完毕后，对照修复前分数与预计目标分数复测最新工作台健康度，核对每一项扣分是否已清零或合理保留，并把反复出现的误判或整理规矩沉淀为长期偏好。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '健康度复测验收单',
        outputPath: '',
      },
    ],
  },
];

export function systemSopDefByKey(key: SystemSopKey): SystemSopDef {
  return SYSTEM_SOP_DEFS.find((d) => d.key === key) ?? SYSTEM_SOP_DEFS[0]!;
}

export type SystemSopMap = Partial<Record<SystemSopKey, string | undefined>>;

export function systemSopKeyForPlaybook(
  playbookId: string,
  map: SystemSopMap | undefined,
): SystemSopKey | null {
  if (!map || !playbookId) return null;
  for (const key of ['knowledge', 'sop', 'tasks', 'audit'] as const) {
    if (map[key] === playbookId) return key;
  }
  return null;
}

export function freshDefaultSteps(key: SystemSopKey): WorkflowStep[] {
  return structuredClone(systemSopDefByKey(key).defaultSteps);
}

export function formatSystemSopPromptBlock(
  def: SystemSopDef,
  title: string,
  version: number,
  steps: WorkflowStep[],
) {
  return {
    名称: title || def.title,
    适用板块: def.boardLabel,
    版本: version,
    步骤: steps.map((s, i) => ({
      顺序: i + 1,
      名称: s.title,
      要求: s.detail,
      需先补充: s.ask || null,
    })),
  };
}
