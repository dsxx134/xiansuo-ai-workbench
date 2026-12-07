// 把带格式标记的成果文字转成能直接贴进朋友圈、小红书的纯文字：去掉标记符号，保留分段和列表。
export function plainText(markdown: string): string {
  return markdown.split('\n').map((raw) => {
    let line = raw;
    if (/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) return null; // 表格的分隔行
    if (/^\s*\|.*\|\s*$/.test(line)) line = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim()).join('\t');
    line = line.replace(/^(\s*)#{1,6}\s+/, '$1').replace(/^(\s*)>\s?/, '$1');
    line = line.replace(/^(\s*)[-*+]\s+\[( |x|X)\]\s+/, (_m, sp: string, done: string) => `${sp}${done === ' ' ? '☐' : '☑'} `).replace(/^(\s*)[-*+]\s+/, '$1• ');
    line = line.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1（$2）');
    line = line.replace(/(\*\*|__)(.+?)\1/g, '$2').replace(/(?<![\w*])\*(?!\s)(.+?)(?<!\s)\*(?![\w*])/g, '$1').replace(/~~(.+?)~~/g, '$1').replace(/`([^`]+)`/g, '$1');
    return /^\s*([-*_]\s*){3,}$/.test(raw) ? '' : line;
  }).filter((l): l is string => l !== null).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}
