// 产出物沉淀去向解析（纯规则）：识别每项待交付物最终落在知识库、业务 SOP、Skill 还是任务成果，并具体到对象与对应步骤。
import type { WorkflowStep } from './workbench-engine';
import { stepSkillsOf } from './sop-skill';

export type DeliverableBoard = 'knowledge' | 'sop' | 'skill' | 'task' | 'unset';

export interface DeliverableDest {
  board: DeliverableBoard;
  boardLabel: string;
  badge: string;
  objectName: string;
  path?: string | undefined;
  missingPath?: boolean | undefined;
  stepIndex?: number | undefined;
  stepTitle?: string | undefined;
  outputKind?: string | undefined;
  skillName?: string | undefined;
  detail: string;
  href?: '/materials' | '/playbooks' | '/skills' | undefined;
}

function bigrams(text: string): Set<string> {
  const clean = text.toLowerCase().replace(/[\s，。？！、：；“”"'（）()【】「」·|/\-—,.!?:;]+/g, '');
  const out = new Set<string>();
  for (let i = 0; i < clean.length - 1; i++) out.add(clean.slice(i, i + 2));
  return out;
}

function matchStepIndex(deliverable: string, delivIndex: number, steps: readonly WorkflowStep[]): number {
  if (!steps.length) return -1;
  const dLow = deliverable.toLowerCase();
  const dBi = bigrams(deliverable);
  let bestIdx = -1;
  let bestScore = 0;

  steps.forEach((s, idx) => {
    let score = 0;
    const outName = s.outputName.trim();
    const outPath = s.outputPath.trim();
    if (outName && (dLow.includes(outName.toLowerCase()) || outName.toLowerCase().includes(dLow.slice(0, 12)))) {
      score += 20;
    }
    if (outPath && dLow.includes(outPath.toLowerCase())) {
      score += 10;
    }
    const hayBi = bigrams(`${outName} ${s.title} ${outPath} ${s.detail}`);
    for (const bg of dBi) {
      if (hayBi.has(bg)) score += 1;
    }
    if (score > bestScore) {
      bestScore = score;
      bestIdx = idx;
    }
  });

  if (bestScore >= 2) return bestIdx;
  // 无明显文本重合时，按工作步骤顺序一一对应
  const workIndices = steps.flatMap((s, i) => (s.kind === 'work' ? [i] : []));
  if (delivIndex < workIndices.length) return workIndices[delivIndex]!;
  return delivIndex < steps.length ? delivIndex : -1;
}

export function resolveDeliverableDests(
  deliverables: readonly string[],
  ctx: {
    steps: readonly WorkflowStep[];
    playbookTitle: string;
    kbPaths: readonly string[];
    skills?: readonly { name: string }[] | undefined;
  },
): DeliverableDest[] {
  const { steps, playbookTitle, kbPaths, skills = [] } = ctx;
  const kbSet = new Set(kbPaths);

  return deliverables.map((raw, i) => {
    const text = raw.trim();
    const stepIndex = matchStepIndex(text, i, steps);
    const step = stepIndex >= 0 ? steps[stepIndex] : undefined;
    const boundSkills = step ? stepSkillsOf(step) : [];
    const skillName = boundSkills.map((k) => k.name.trim()).filter(Boolean).join(' + ') || undefined;
    const baseStepInfo = step
      ? {
          stepIndex,
          stepTitle: step.title,
          outputKind: step.output,
          ...(skillName ? { skillName } : {}),
        }
      : {};

    if (step && step.kind !== 'work') {
      return {
        board: 'task',
        boardLabel: '任务执行记录',
        badge: '仅人工执行',
        objectName: step.title,
        ...baseStepInfo,
        detail: `由第 ${stepIndex + 1} 步「${step.title}」人工确认完成，仅记录在本任务中，不会自动向外发布或沉淀文件。`,
      };
    }

    const explicitSkill = /\bskill\b|技能/i.test(text);
    const explicitSop = /\bsop\b|标准流程/i.test(text);
    const matchesOutputName = !!(step?.outputName.trim() && text.toLowerCase().includes(step.outputName.trim().toLowerCase()));

    if (explicitSkill && !matchesOutputName) {
      const matchedSkill = skills.find((sk) => text.toLowerCase().includes(sk.name.toLowerCase()))?.name || skillName || '对应 Skill（确认时可选现有或新建增量 Skill）';
      return {
        board: 'skill',
        boardLabel: 'Skill',
        badge: `Skill · ${matchedSkill}`,
        objectName: matchedSkill,
        ...baseStepInfo,
        href: '/skills',
        detail: `这项产出面向工作规范沉淀，最终写入「Skill / ${matchedSkill}」，也可在执行结束后的调优中选存为增量 Skill。`,
      };
    }

    if (explicitSop && !matchesOutputName) {
      const sopName = playbookTitle.trim() || '当前新建业务 SOP';
      return {
        board: 'sop',
        boardLabel: '业务 SOP',
        badge: `业务 SOP · ${sopName}`,
        objectName: sopName,
        ...baseStepInfo,
        href: '/playbooks',
        detail: `这项产出用于修订或沉淀标准流程，最终归属「业务 SOP / ${sopName}」。`,
      };
    }

    const path = step?.outputPath.trim() ?? '';
    if (step && path) {
      const objectName = step.outputName.trim() || step.title;
      const missingPath = !kbSet.has(path);
      return {
        board: 'knowledge',
        boardLabel: '知识库',
        badge: `知识库 · ${path}`,
        objectName,
        path,
        missingPath,
        ...baseStepInfo,
        href: '/materials',
        detail: `第 ${stepIndex + 1} 步「${step.title}」确认后，将作为「${objectName}」（${step.output}）自动归档到知识库目录「${path}」${missingPath ? '（该目录尚未建，可在对应步骤卡一键新建）' : ''}。`,
      };
    }

    if (skillName && /规范|写法|方法/i.test(text)) {
      return {
        board: 'skill',
        boardLabel: 'Skill',
        badge: `Skill · ${skillName}`,
        objectName: skillName,
        ...baseStepInfo,
        href: '/skills',
        detail: `这项产出面向工作规范沉淀，最终写入「Skill / ${skillName}」，也可在执行结束后的调优中选存为增量 Skill。`,
      };
    }

    if (/流程|模板/i.test(text)) {
      const sopName = playbookTitle.trim() || '当前新建业务 SOP';
      return {
        board: 'sop',
        boardLabel: '业务 SOP',
        badge: `业务 SOP · ${sopName}`,
        objectName: sopName,
        ...baseStepInfo,
        href: '/playbooks',
        detail: `这项产出用于修订或沉淀标准流程，最终归属「业务 SOP / ${sopName}」。`,
      };
    }

    if (step) {
      const objectName = step.outputName.trim() || step.title;
      return {
        board: 'unset',
        boardLabel: '未定沉淀位置',
        badge: '未定沉淀位置',
        objectName,
        ...baseStepInfo,
        detail: `对应第 ${stepIndex + 1} 步「${step.title}」尚未指定知识库目录，暂仅保存在本任务成果中；可在下方第 ${stepIndex + 1} 步卡片挑选要归档的知识库分类。`,
      };
    }

    return {
      board: 'task',
      boardLabel: '任务成果',
      badge: '任务成果',
      objectName: text.slice(0, 40) || '本任务成果',
      detail: '确认后保存在当前任务的成果列表中，可随时查看或复制到其他地方。',
    };
  });
}
