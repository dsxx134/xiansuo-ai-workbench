// 工作台 3 套「默认自整理 SOP」的纯定义与提示词整形工具：分别驱动 知识库 / 业务 SOP / 任务清单 右侧对话栏。
import type { WorkflowStep } from './workbench-engine';

export type SystemSopKey = 'knowledge' | 'sop' | 'tasks';

export interface SystemSopDef {
  key: SystemSopKey;
  title: string;
  purpose: string;
  boardLabel: string;
  boardRoute: '/materials' | '/playbooks' | '/tasks';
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
        detail: '检查标题是否清楚可读，建议命名统一按「【主题/类型】核心内容（日期或对象）」整理，提议清单供人勾选确认后改名，绝不改动电脑原文件夹里的真实文件名。',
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
        detail: '收到新流程或想调整做法时，先核对机主现有「我的 SOP」里是否已有同类流程；优先在原 SOP 上优化出一版新的试跑版本，避免同一种事建出一堆重复流程。',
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
        title: '判断高/中/低优先级与近/长期',
        detail: '依据截止时间、轮到谁处理以及业务紧迫度，区分现在要盯的近期重要任务和可延后规划的长期事项，避免所有事都标成高优。',
        kind: 'work',
        requiresConfirmation: true,
        pauseOnQuestion: false,
        needs: [],
        output: '文档',
        ask: '',
        outputName: '优先级与节奏建议',
        outputPath: '',
      },
      {
        id: 'sys-tasks-3',
        title: '发现重复、过期或可归档任务',
        detail: '找出标题重复、长期停滞无进展或只建了测试草稿的任务，只列出来由机主在列表里逐条勾选确认新建或删除，AI 不直接删除。',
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
  for (const key of ['knowledge', 'sop', 'tasks'] as const) {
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
