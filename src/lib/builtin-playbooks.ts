import type { WorkflowStep } from './workbench-engine';
import { PRESET_PLAYBOOKS } from '@/cloud/preset-playbooks';

// 参考草稿只是数据：底座不认识其中任何一套。它们没有经过用户审定，用户复制成自己的试跑版、跑顺后才固化。
export interface BuiltinPlaybook { key: string; title: string; when: string; steps: WorkflowStep[] }

const BASE_PLAYBOOKS: BuiltinPlaybook[] = [
  {
    key: 'lead-trial',
    title: '给线索出获客试做结果',
    when: '手里有一位线索或客户的资料（例如他填的诊断表），想先给他一份具体的结果，让他看到效果再决定是否付费。',
    steps: [
      { id: 'diagnose', title: '找出他的获客卡点', kind: 'work', requiresConfirmation: true, pauseOnQuestion: false, needs: ['client', 'business'], output: '文档', ask: '', outputName: '获客卡点分析', outputPath: '客户资料',
        detail: '依据这位客户自己填写或说过的内容，说明他在获客上卡在哪里。逐条引用他的原话（用「」标出）。每个卡点写明：具体表现、可能的原因、优先级。最后给出“建议先解决哪一个，为什么”。只用资料里有的信息；资料没有提到的，列入需要补问的事项。' },
      { id: 'topics', title: '定内容方向和选题', kind: 'work', requiresConfirmation: true, pauseOnQuestion: false, needs: ['client'], output: '表格', ask: '', outputName: '内容方向和选题表', outputPath: '内容素材',
        detail: '站在这位客户想吸引的人（他的目标客户）的角度，从他们的需求和痛点出发，给出 3 个内容方向和 10 个选题。每个选题一行，写明：选题、针对哪个痛点、适合图文还是短视频、想引导对方做什么。选题必须贴合他的行业和产品，不要写放在任何行业都能用的题目。' },
      { id: 'drafts', title: '写 3 篇笔记初稿', kind: 'work', requiresConfirmation: true, pauseOnQuestion: false, needs: ['client'], output: '内容', ask: '', outputName: '笔记初稿', outputPath: '内容素材',
        detail: '从上一步的选题里挑最适合先发的 3 个，各写一篇改一改就能发的笔记初稿：标题、正文（300–500 字，口语化）、话题标签、配图建议。不编造价格、资质、功效、案例和数据；需要客户提供的真实信息用【待客户补充：……】标出。' },
    ],
  },
];

export const BUILTIN_PLAYBOOKS: BuiltinPlaybook[] = [...BASE_PLAYBOOKS, ...PRESET_PLAYBOOKS];

export const builtinId = (key: string) => `builtin:${key}`;
export const findBuiltin = (id: string | null) => BUILTIN_PLAYBOOKS.find((p) => builtinId(p.key) === id);
