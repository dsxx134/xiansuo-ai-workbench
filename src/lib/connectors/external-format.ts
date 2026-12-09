// 飞书妙记与腾讯会议返回结果的纯格式化与解析工具（零进程、零网络，方便单测）。

export function formatFeishuMinuteDoc(input: {
  token: string;
  title?: string | undefined;
  summary?: string | undefined;
  todos?: string[] | undefined;
  chapters?: { title?: string; start_time?: string }[] | undefined;
  keywords?: string[] | undefined;
  transcript?: string | undefined;
  url?: string | undefined;
}): { title: string; content: string } {
  const title = (input.title ?? '').replace(/\u0000/g, '').trim().slice(0, 120) || `飞书妙记 ${input.token}`;
  const parts: string[] = [];
  if (input.url) parts.push(`来源链接：${input.url}`);
  if (input.keywords?.length) parts.push(`关键词：${input.keywords.filter(Boolean).join('、')}`);
  if (input.summary?.trim()) parts.push(`## 智能总结\n${input.summary.trim()}`);
  if (input.todos?.length) {
    const clean = input.todos.map((s) => s.trim()).filter(Boolean);
    if (clean.length) parts.push(`## 待办事项\n${clean.map((t) => `- ${t}`).join('\n')}`);
  }
  if (input.chapters?.length) {
    const lines = input.chapters
      .map((c) => {
        const t = (c.title ?? '').trim();
        const at = (c.start_time ?? '').trim();
        return t ? `- ${at ? `[${at}] ` : ''}${t}` : '';
      })
      .filter(Boolean);
    if (lines.length) parts.push(`## 章节目录\n${lines.join('\n')}`);
  }
  if (input.transcript?.trim()) {
    parts.push(`## 完整逐字稿\n${input.transcript.trim()}`);
  } else if (!parts.length || (parts.length <= 2 && !input.summary?.trim())) {
    parts.push('（这条妙记暂未生成总结或文字逐字稿）');
  }
  return { title, content: parts.join('\n\n').replace(/\u0000/g, '').trim() };
}

export function isTmeetEmptyTranscriptError(text: string): boolean {
  return /500260|108030002|30002|无有效转写内容|纪要无内容/i.test(text);
}

export function parseTmeetStatusText(text: string): {
  loggedIn: boolean;
  user: string;
  tokenExpired: boolean;
  refreshValid: boolean;
} {
  if (/not logged in/i.test(text) || !/logged in/i.test(text)) {
    return { loggedIn: false, user: '', tokenExpired: true, refreshValid: false };
  }
  const userMatch = /UserName:\s*([^\r\n]+)/i.exec(text);
  const user = (userMatch?.[1] ?? '').replace(/<[^>]+>/g, '').trim();
  const tokenExpired = /AccessToken:\s*expired/i.test(text);
  const refreshValid = /RefreshToken:\s*valid/i.test(text);
  // 实测 RefreshToken valid 时，CLI 调用业务命令会自动静默刷新，视为已连接。
  return {
    loggedIn: !tokenExpired || refreshValid,
    user,
    tokenExpired,
    refreshValid,
  };
}

export interface TmeetTranscriptParagraph {
  pid?: string;
  start_time?: string;
  end_time?: string;
  speaker?: { user_name?: string; user_id?: string };
  sentences?: {
    start_time?: string;
    words?: { text?: string }[];
    text?: string;
  }[];
}

export function formatTmeetParagraphs(paragraphs: TmeetTranscriptParagraph[]): string {
  const lines: string[] = [];
  for (const p of paragraphs) {
    const speaker = (p.speaker?.user_name ?? '').trim() || '参会人';
    const time = (p.start_time ?? '').trim();
    const sentenceText = (p.sentences ?? [])
      .map((s) => {
        if (typeof s.text === 'string' && s.text.trim()) return s.text.trim();
        return (s.words ?? []).map((w) => w.text ?? '').join('').trim();
      })
      .filter(Boolean)
      .join(' ');
    if (!sentenceText) continue;
    lines.push(`${speaker}${time ? ` ${time}` : ''}：${sentenceText}`);
  }
  return lines.join('\n');
}

export function formatTmeetRecordDoc(input: {
  recordFileId: string;
  title?: string | undefined;
  startTime?: string | undefined;
  durationSeconds?: number | undefined;
  minutesText?: string | undefined;
  todos?: string[] | undefined;
  transcriptText?: string | undefined;
  transcriptComplete?: boolean | undefined;
}): { title: string; content: string } {
  const title = (input.title ?? '').replace(/\u0000/g, '').trim().slice(0, 120) || `腾讯会议录制 ${input.recordFileId}`;
  const parts: string[] = [];
  const meta: string[] = [];
  if (input.startTime) meta.push(`开始时间：${input.startTime}`);
  if (typeof input.durationSeconds === 'number' && input.durationSeconds > 0) {
    const mins = Math.max(1, Math.round(input.durationSeconds / 60));
    meta.push(`时长：约 ${mins} 分钟`);
  }
  if (meta.length) parts.push(meta.join(' · '));
  if (input.minutesText?.trim()) parts.push(`## 智能纪要\n${input.minutesText.trim()}`);
  if (input.todos?.length) {
    const clean = input.todos.map((s) => s.trim()).filter(Boolean);
    if (clean.length) parts.push(`## 待办事项\n${clean.map((t) => `- ${t}`).join('\n')}`);
  }
  if (input.transcriptText?.trim()) {
    const incompleteHint = input.transcriptComplete === false ? '> 注意：当前账号仅对部分参会时段有逐字稿权限，以下为可见时段内容。\n\n' : '';
    parts.push(`## 完整逐字稿\n${incompleteHint}${input.transcriptText.trim()}`);
  }
  if (!input.minutesText?.trim() && !input.transcriptText?.trim()) {
    parts.push('（这条云录制没有有效语音转写或尚未生成纪要；可能是静音测试、录制时间极短，或转码仍在进行中。）');
  }
  return { title, content: parts.join('\n\n').replace(/\u0000/g, '').trim() };
}

export function formatTmeetMinuteDoc(input: {
  minuteId: string;
  title?: string | undefined;
  createdAt?: string | undefined;
  overview?: string | undefined;
  summaryPoints?: string[] | undefined;
  todos?: string[] | undefined;
}): { title: string; content: string } {
  const title = (input.title ?? '').replace(/\u0000/g, '').trim().slice(0, 120) || `腾讯会议元宝纪要 ${input.minuteId}`;
  const parts: string[] = [];
  if (input.createdAt) parts.push(`生成时间：${input.createdAt}`);
  if (input.overview?.trim()) parts.push(`## 会议概览\n${input.overview.trim()}`);
  if (input.summaryPoints?.length) {
    const pts = input.summaryPoints.map((s) => s.trim()).filter(Boolean);
    if (pts.length) parts.push(`## 关键要点\n${pts.map((p) => `- ${p}`).join('\n')}`);
  }
  if (input.todos?.length) {
    const ts = input.todos.map((s) => s.trim()).filter(Boolean);
    if (ts.length) parts.push(`## 待办事项\n${ts.map((t) => `- ${t}`).join('\n')}`);
  }
  if (!input.overview?.trim() && !input.summaryPoints?.length && !input.todos?.length) {
    parts.push('（这条元宝纪要暂无可读取内容）');
  }
  return { title, content: parts.join('\n\n').replace(/\u0000/g, '').trim() };
}
