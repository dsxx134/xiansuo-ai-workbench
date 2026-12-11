// 成果卡片正文与底部发布元信息拆分 + 零依赖中英文差异对比（红删绿增行内高亮）。

const META_MARKER_RE = /^(?:---|——+|===+)\s*$/;
const META_LINE_RE = /^(?:建议发布时间|发布时间|配图建议|配图|写法|结构|口径核对|引用口径|依据|来源|备注|标签)[：:]/;

export function splitBodyAndMeta(text: string): { main: string; meta: string; separator: string } {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');

  // 1. 优先识别显式分隔线（---）且后半段为发布备注/口径核对等元信息
  for (let i = lines.length - 1; i >= 1; i -= 1) {
    const line = lines[i]?.trim() ?? '';
    if (!META_MARKER_RE.test(line)) continue;
    const after = lines.slice(i + 1).map((l) => l.trim()).filter(Boolean);
    if (after.length > 0 && after.some((l) => META_LINE_RE.test(l))) {
      return {
        main: lines.slice(0, i).join('\n').trimEnd(),
        meta: lines.slice(i + 1).join('\n').trim(),
        separator: '\n\n---\n',
      };
    }
  }

  // 2. 无分隔线时，从末尾连续扫描元信息行（例如“建议发布时间：… / 配图建议：… / 口径核对：…”）
  let metaStart = lines.length;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const trimmed = lines[i]?.trim() ?? '';
    if (!trimmed) {
      if (metaStart < lines.length) continue;
      continue;
    }
    if (META_LINE_RE.test(trimmed)) {
      metaStart = i;
    } else {
      break;
    }
  }
  if (metaStart < lines.length && metaStart > 0) {
    return {
      main: lines.slice(0, metaStart).join('\n').trimEnd(),
      meta: lines.slice(metaStart).join('\n').trim(),
      separator: '\n\n',
    };
  }

  return { main: normalized.trim(), meta: '', separator: '' };
}

export function joinBodyAndMeta(main: string, meta: string, separator = '\n\n'): string {
  const cleanMain = main.trim();
  const cleanMeta = meta.trim();
  if (!cleanMeta) return cleanMain;
  if (!cleanMain) return cleanMeta;
  return `${cleanMain}${separator || '\n\n'}${cleanMeta}`;
}

export type DiffSegment = { kind: 'equal' | 'del' | 'add'; text: string };
export type DiffResult = {
  segments: DiffSegment[];
  addedChars: number;
  removedChars: number;
  changedChars: number;
  identical: boolean;
};

// 将文本拆成适合中英文的细粒度 token（汉字逐字、英文/数字按词、标点与换行独立）
function tokenize(text: string): string[] {
  const out: string[] = [];
  const re = /\n|[A-Za-z0-9_]+|[\u4e00-\u9fff]|[^\sA-Za-z0-9_\u4e00-\u9fff]+|[ \t]+/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) out.push(m[0]);
  return out;
}

function mergeSegments(raw: DiffSegment[]): DiffSegment[] {
  const merged: DiffSegment[] = [];
  for (const seg of raw) {
    if (!seg.text) continue;
    const last = merged[merged.length - 1];
    if (last && last.kind === seg.kind) {
      last.text += seg.text;
    } else {
      merged.push({ ...seg });
    }
  }
  return merged;
}

// 对单段文本跑 LCS 细粒度行内差异（大段自动退回行级 LCS，保证 O(1) 毫秒级渲染）
function lcsDiff(a: string[], b: string[]): DiffSegment[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA -= 1;
    endB -= 1;
  }

  const out: DiffSegment[] = [];
  if (start > 0) out.push({ kind: 'equal', text: a.slice(0, start).join('') });

  const midA = a.slice(start, endA);
  const midB = b.slice(start, endB);

  if (midA.length === 0 && midB.length === 0) {
    // identical
  } else if (midA.length === 0) {
    out.push({ kind: 'add', text: midB.join('') });
  } else if (midB.length === 0) {
    out.push({ kind: 'del', text: midA.join('') });
  } else if (midA.length * midB.length > 1_000_000) {
    // 超长段落退回整段删/增，防止内存峰值（100 万单元约 2MB Uint16Array，足以覆盖 1500×650 字级精算）
    out.push({ kind: 'del', text: midA.join('') });
    out.push({ kind: 'add', text: midB.join('') });
  } else {
    const m = midA.length;
    const n = midB.length;
    const dp = new Uint16Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i -= 1) {
      const row = i * stride;
      const nextRow = (i + 1) * stride;
      for (let j = n - 1; j >= 0; j -= 1) {
        if (midA[i] === midB[j]) {
          dp[row + j] = (dp[nextRow + j + 1] ?? 0) + 1;
        } else {
          const down = dp[nextRow + j] ?? 0;
          const right = dp[row + j + 1] ?? 0;
          dp[row + j] = down >= right ? down : right;
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m && j < n) {
      if (midA[i] === midB[j]) {
        out.push({ kind: 'equal', text: midA[i]! });
        i += 1;
        j += 1;
      } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + j + 1] ?? 0)) {
        out.push({ kind: 'del', text: midA[i]! });
        i += 1;
      } else {
        out.push({ kind: 'add', text: midB[j]! });
        j += 1;
      }
    }
    while (i < m) {
      out.push({ kind: 'del', text: midA[i]! });
      i += 1;
    }
    while (j < n) {
      out.push({ kind: 'add', text: midB[j]! });
      j += 1;
    }
  }

  if (endA < a.length) out.push({ kind: 'equal', text: a.slice(endA).join('') });
  return mergeSegments(out);
}

export function diffTextBlocks(before: string, after: string): DiffResult {
  const a = before.replace(/\r\n/g, '\n');
  const b = after.replace(/\r\n/g, '\n');
  if (a === b) {
    return {
      segments: a ? [{ kind: 'equal', text: a }] : [],
      addedChars: 0,
      removedChars: 0,
      changedChars: 0,
      identical: true,
    };
  }
  const segments = lcsDiff(tokenize(a), tokenize(b));
  let addedChars = 0;
  let removedChars = 0;
  for (const s of segments) {
    if (s.kind === 'add') addedChars += s.text.length;
    else if (s.kind === 'del') removedChars += s.text.length;
  }
  return {
    segments,
    addedChars,
    removedChars,
    changedChars: addedChars + removedChars,
    identical: addedChars === 0 && removedChars === 0,
  };
}
