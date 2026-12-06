// 从还没生成完的 JSON 文字里取出某个字符串字段目前已有的部分，用于边生成边显示。
export function partialString(json: string, key: string): string {
  const at = json.indexOf(`"${key}"`);
  if (at < 0) return '';
  const colon = json.indexOf(':', at + key.length + 2);
  if (colon < 0) return '';
  let i = json.indexOf('"', colon);
  if (i < 0) return '';
  let out = '';
  for (i += 1; i < json.length; i++) {
    const c = json[i];
    if (c === '"') break;
    if (c !== '\\') { out += c; continue; }
    const n = json[i + 1];
    if (n === undefined) break;
    if (n === 'u') { const hex = json.slice(i + 2, i + 6); if (hex.length < 4) break; out += String.fromCharCode(parseInt(hex, 16)); i += 5; continue; }
    out += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'r' ? '' : n;
    i += 1;
  }
  return out;
}

// 同一个字段出现多次时（例如每个对象的正文），把目前已有的各段依次取出。
export function partialStrings(json: string, key: string): string[] {
  const out: string[] = []; let from = 0;
  for (;;) {
    const at = json.indexOf(`"${key}"`, from);
    if (at < 0) return out;
    const text = partialString(json.slice(at), key);
    if (text) out.push(text);
    from = at + key.length + 2;
  }
}
