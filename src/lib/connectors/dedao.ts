// 得到 / Get 笔记官方开放接口纯描述（不碰文件、不做网络请求、严禁任何 App 私密接口抓包或反代）。
export const DEDAO_OPENAPI_BASE = 'https://openapi.biji.com';

export interface DedaoActionSpec {
  id: 'recall' | 'notes' | 'detail' | 'sprout_archive';
  title: string;
  description: string;
  risk: 'read';
}

export const DEDAO = {
  id: 'dedao',
  title: '得到 / 笔记',
  openApiBase: DEDAO_OPENAPI_BASE,
  actions: [
    {
      id: 'sprout_archive',
      title: '得到 · 历史「灵感发芽」归档',
      description: '从工作台知识库已归档的灵感发芽卡片中只读召回相关灵感（纯只读文件检索）',
      risk: 'read',
    },
    {
      id: 'recall',
      title: '得到 · 开放接口语义召回',
      description: '通过官方 openapi.biji.com 只读检索笔记与灵感（需本机 DEDAO_OPENAPI_TOKEN）',
      risk: 'read',
    },
    {
      id: 'notes',
      title: '得到 · 最近笔记列表',
      description: '通过官方 openapi.biji.com 拉取最近笔记列表（只读）',
      risk: 'read',
    },
    {
      id: 'detail',
      title: '得到 · 读取单篇笔记详情',
      description: '通过官方 openapi.biji.com 读取单篇笔记正文与时间（只读）',
      risk: 'read',
    },
  ] satisfies readonly DedaoActionSpec[],
} as const;

export interface DedaoSnippet {
  title: string;
  content: string;
  createdAt?: string | undefined;
}

export function extractDedaoSnippets(raw: unknown, limit = 3): DedaoSnippet[] {
  if (!raw || typeof raw !== 'object') return [];
  const obj = raw as Record<string, unknown>;
  const data = (obj['data'] && typeof obj['data'] === 'object' ? (obj['data'] as Record<string, unknown>) : obj);
  const candidates =
    (Array.isArray(data['list']) ? data['list'] : null) ??
    (Array.isArray(data['items']) ? data['items'] : null) ??
    (Array.isArray(data['notes']) ? data['notes'] : null) ??
    (data['note'] && typeof data['note'] === 'object' ? [data['note']] : null) ??
    (typeof data['content'] === 'string' || typeof data['title'] === 'string' ? [data] : []);

  const out: DedaoSnippet[] = [];
  for (const row of candidates) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const title = String(r['title'] ?? r['note_title'] ?? r['subject'] ?? '得到笔记').trim().slice(0, 120) || '得到笔记';
    const content = String(r['content'] ?? r['text'] ?? r['summary'] ?? r['body'] ?? '').trim().slice(0, 1500);
    if (!content) continue;
    const createdAt = typeof r['created_at'] === 'string' ? r['created_at'] : typeof r['updated_at'] === 'string' ? r['updated_at'] : undefined;
    out.push({ title, content, ...(createdAt ? { createdAt } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

// 防止 64 位雪花整数 ID 在 JSON.parse 时被转成 float64 丢精度：解析前先把 15 位以上的整数 id 字段转成字符串。
export function parseGetnoteJson(raw: string): unknown {
  const safe = raw.replace(/("(?:id|note_id|parent_id|meeting_id)"\s*:\s*)(\d{15,25})\b/g, '$1"$2"');
  return JSON.parse(safe);
}

export function formatGetnoteNote(
  noteObj: Record<string, unknown>,
  fallbackTitle = '得到大脑笔记',
): { id: string; title: string; content: string; generating: boolean } {
  const id = String(noteObj['note_id'] ?? noteObj['id'] ?? '').trim();
  const title = String(noteObj['title'] ?? fallbackTitle).replace(/\u0000/g, '').trim().slice(0, 120) || fallbackTitle;
  const status = String(noteObj['generation_status'] ?? 'completed').toLowerCase();
  const generating = status === 'generating' || status === 'attachment_processing' || status === 'initializing';

  const parts: string[] = [];
  if (generating) {
    parts.push('> 提示：这条笔记的 AI 整理还在生成中，当前先同步已有部分；稍后可点「重新同步」补全。');
  }

  const summary = String(noteObj['content'] ?? noteObj['body'] ?? noteObj['summary'] ?? '').trim();
  if (summary) parts.push(`## AI 要点总结\n${summary}`);

  if (Array.isArray(noteObj['meeting_todos']) && noteObj['meeting_todos'].length) {
    const todos = noteObj['meeting_todos']
      .map((t) => (typeof t === 'string' ? t : typeof t === 'object' && t ? String((t as Record<string, unknown>)['content'] ?? (t as Record<string, unknown>)['text'] ?? '') : ''))
      .map((s) => s.trim())
      .filter(Boolean);
    if (todos.length) parts.push(`## 待办事项\n${todos.map((t) => `- ${t}`).join('\n')}`);
  }

  const timeline = noteObj['chapter_timeline'] ?? noteObj['timeline'];
  if (Array.isArray(timeline) && timeline.length) {
    const lines = timeline
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const r = item as Record<string, unknown>;
        const t = String(r['title'] ?? r['text'] ?? r['content'] ?? '').trim();
        return t ? `- ${t}` : '';
      })
      .filter(Boolean);
    if (lines.length) parts.push(`## 时间线\n${lines.join('\n')}`);
  } else if (timeline && typeof timeline === 'object' && Array.isArray((timeline as Record<string, unknown>)['moments'])) {
    const moments = (timeline as Record<string, unknown>)['moments'] as unknown[];
    const lines = moments
      .map((item) => {
        if (!item || typeof item !== 'object') return '';
        const t = String((item as Record<string, unknown>)['text'] ?? '').trim();
        return t ? `- ${t}` : '';
      })
      .filter(Boolean);
    if (lines.length) parts.push(`## 时间线\n${lines.join('\n')}`);
  }

  const audio = noteObj['audio'] && typeof noteObj['audio'] === 'object' ? (noteObj['audio'] as Record<string, unknown>) : null;
  const transcript = audio ? String(audio['original'] ?? audio['transcript'] ?? '').trim() : '';
  if (transcript) {
    parts.push(`## 完整录音逐字稿\n${transcript}`);
  } else if (!parts.length) {
    parts.push('（这条记录暂无可读取的正文或录音逐字稿）');
  }

  return {
    id,
    title,
    content: parts.join('\n\n').replace(/\u0000/g, '').trim(),
    generating,
  };
}
