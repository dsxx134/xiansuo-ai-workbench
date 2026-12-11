// 「轮到你本人去做」的步骤（发布、联系客户、花钱）在任务页上怎么说、给你看哪份成品。纯规则，不碰界面和数据库。
import { plainText } from './doc-text';
import { RISKY_DONE_LABEL, RISKY_KINDS, type StepOutput } from './workbench-engine';

export type HumanKind = (typeof RISKY_KINDS)[number];
export const isHumanKind = (kind: string): kind is HumanKind => (RISKY_KINDS as readonly string[]).includes(kind);

export const HUMAN_TEXT: Record<HumanKind, { lead: string; deliverable: string; noteAsk: string; noteHint: string; done: string }> = {
  publish: { lead: '把下面的成品发出去，发完回来点「我已发完」。工作台不会替你发。', deliverable: '要发的成品', noteAsk: '发的时候改了字，或有哪条没发？点这里记一句', noteHint: '发的时候改了字、或有哪条没发？记一句（可不填）', done: RISKY_DONE_LABEL.publish },
  contact: { lead: '照下面的成品去联系对方，联系完回来点「我已联系」。工作台不会替你联系。', deliverable: '要用的成品', noteAsk: '对方怎么回的，或有人没联系上？点这里记一句', noteHint: '对方怎么回的、或有哪位没联系上？记一句（可不填）', done: RISKY_DONE_LABEL.contact },
  spend: { lead: '照下面的内容由你本人去付款，付完回来点「我已付款」。工作台不会替你花钱。', deliverable: '要照着办的内容', noteAsk: '实际付的和上面不一样？点这里记一句', noteHint: '实际付了多少、或有变化？记一句（可不填）', done: RISKY_DONE_LABEL.spend },
};

// 这一步要用的成品：前面已经做完、不是先占位的成果里，优先取离得最近的「内容」类成果（成稿），没有就取离得最近的那份。
export function deliverableOf<S extends { id: string; status: string; output?: string }>(steps: S[], outputs: StepOutput[], stepId: string): { step: S; output: StepOutput } | null {
  const at = steps.findIndex((s) => s.id === stepId);
  const ready: { step: S; output: StepOutput }[] = [];
  for (let i = at - 1; i >= 0; i--) {
    const step = steps[i]; if (!step || step.status !== 'done') continue;
    const output = outputs.find((o) => o.stepId === step.id);
    if (output && !output.held) ready.push({ step, output });
  }
  return ready.find((r) => r.step.output === '内容') ?? ready[0] ?? null;
}

export interface DeliverableNote { label: string; text: string; long: boolean }
const NOTE_LONG = 120;
const TRAILING_META_LINE_RE =
  /^\s*(建议发布时间|发布时间|配图建议|配图|写法|结构|口径核对|引用口径|预审改动|依据|出处|来源|备注|标签)[：:]\s*(.*)$/;

function parseNoteLines(lines: string[]): DeliverableNote[] {
  const notes: DeliverableNote[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = /^\s*([^：:\s][^：:]{0,19})[：:]\s*(.*)$/.exec(line);
    const last = notes[notes.length - 1];
    if (m?.[1]) notes.push({ label: m[1].trim(), text: (m[2] ?? '').trim(), long: false });
    else if (last) last.text = `${last.text}\n${line.trim()}`.trim();
    else notes.push({ label: '附注', text: line.trim(), long: false });
  }
  return notes.map((n) => ({ ...n, long: n.text.length > NOTE_LONG }));
}

// 正文里独占一行的 --- 以上是可以直接拿去用的正文，以下是附注（每个「标签：」起一条）；
// 若没有分隔线但末尾连续出现发布备注行（如「建议发布时间：」「配图建议：」「写法：」「口径核对：」），也自动拆进附注，避免复制正文时带进发布说明。
export function splitDeliverable(body: string): { text: string; notes: DeliverableNote[] } {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const cut = lines.findIndex((l) => /^\s*-{3,}\s*$/.test(l));
  if (cut >= 0) {
    const text = lines.slice(0, cut).join('\n').trim();
    if (!text) return { text: body.trim(), notes: [] };
    return { text, notes: parseNoteLines(lines.slice(cut + 1)) };
  }

  let metaStart = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (!trimmed) continue;
    if (TRAILING_META_LINE_RE.test(trimmed)) {
      metaStart = i;
    } else {
      break;
    }
  }
  if (metaStart < lines.length && metaStart > 0) {
    const text = lines.slice(0, metaStart).join('\n').trim();
    if (text) {
      return { text, notes: parseNoteLines(lines.slice(metaStart)) };
    }
  }

  return { text: body.trim(), notes: [] };
}

/** 提取可直接粘贴发布的纯正文（自动剥离 --- 以下或末尾的发布时间/配图/口径附注，以及 Markdown 标记） */
export function copyableDeliverableText(body: string): string {
  return plainText(splitDeliverable(body).text);
}

const FOLDED_NOTE_LABEL = /(写法|口径|核对|预审|改动|依据|出处|参考|思路|策略|结构|复盘|合规|检查|说明|理由)/;

/**
 * 成品附注分流：发布时间、配图建议等立刻执行信息常驻展示；写法、口径核对、超长改动说明收进折叠区。
 */
export function partitionDeliverableNotes(notes: DeliverableNote[]): { visible: DeliverableNote[]; folded: DeliverableNote[] } {
  const visible: DeliverableNote[] = [];
  const folded: DeliverableNote[] = [];
  for (const n of notes) {
    if (n.long || FOLDED_NOTE_LABEL.test(n.label)) folded.push(n);
    else visible.push(n);
  }
  return { visible, folded };
}
