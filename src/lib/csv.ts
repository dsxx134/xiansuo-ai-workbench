// 解析表格文字（逗号分隔，支持引号、引号内换行和逗号）。只在浏览器里解析文字，不保存文件本身。
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (quoted) {
      if (c === '"') { if (src[i + 1] === '"') { cell += '"'; i++; } else quoted = false; }
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && src[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      rows.push(row); row = [];
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((v) => v.trim() !== ''));
}

export interface ImportedMaterial { title: string; content: string; real_name: string; alias: string; raw: Record<string, string> }

const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export const aliasFor = (n: number) => `客户 ${n < 26 ? letters[n] : n + 1}`;

// 每一行变成一份客户资料：内容是“列名：回答”，空回答不写；原始回答原样保留，便于核对。
export function rowsToMaterials(rows: string[][], startIndex = 0): ImportedMaterial[] {
  const header = rows[0];
  if (!header || rows.length < 2) return [];
  return rows.slice(1).map((r, i) => {
    const raw: Record<string, string> = {};
    const lines: string[] = [];
    header.forEach((h, col) => {
      const key = h.trim() || `第 ${col + 1} 列`;
      const value = (r[col] ?? '').trim();
      if (!value) return;
      raw[key] = value;
      lines.push(`${key}：${value}`);
    });
    const first = (r[0] ?? '').trim();
    const real_name = (first.split(/[，,、\s]/)[0] ?? '').slice(0, 20);
    return { title: first.slice(0, 60) || `第 ${i + 1} 行`, content: lines.join('\n'), real_name, alias: aliasFor(startIndex + i), raw };
  }).filter((m) => m.content);
}
