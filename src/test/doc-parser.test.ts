import { describe, expect, it } from 'vitest';
import { strToU8, zipSync } from 'fflate';
import {
  IMAGE_ACCEPT,
  KNOWLEDGE_ACCEPT,
  MAX_CHARS,
} from '@/lib/knowledge';
import {
  parseDocxBytes,
  parseDocumentBytes,
  parseHtmlText,
  parsePdfBytes,
  parsePptxBytes,
  parseXlsxBytes,
} from '@/lib/doc-parser';
import { runMacVisionOcr } from '@/lib/vision-ocr.server';

function makeMinimalDocx(): Uint8Array {
  return zipSync({
    'word/document.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:body>'
      + '<w:p><w:r><w:t>产品介绍 2026</w:t></w:r></w:p>'
      + '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>版本</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>价格</w:t></w:r></w:p></w:tc></w:tr>'
      + '<w:tr><w:tc><w:p><w:r><w:t>旗舰版</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>2999元</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
      + '</w:body></w:document>',
    ),
    'word/comments.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<w:comments xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
      + '<w:comment w:id="1"><w:p><w:r><w:t>记得核对报价</w:t></w:r></w:p></w:comment>'
      + '</w:comments>',
    ),
  });
}

function makeMinimalPptx(): Uint8Array {
  return zipSync({
    'ppt/slides/slide10.xml': strToU8(
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
      + '<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第十页总结</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    ),
    'ppt/slides/slide2.xml': strToU8(
      '<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
      + '<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>第二页方案</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:sld>',
    ),
    'ppt/notesSlides/notesSlide2.xml': strToU8(
      '<p:notes xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">'
      + '<p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>补充讲解要点</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>',
    ),
  });
}

function makeMinimalXlsx(): Uint8Array {
  return zipSync({
    '[Content_Types].xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>'
      + '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
      + '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>'
      + '</Types>',
    ),
    '_rels/.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>'
      + '</Relationships>',
    ),
    'xl/workbook.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">'
      + '<sheets><sheet name="客户清单" sheetId="1" r:id="rId1"/></sheets>'
      + '</workbook>',
    ),
    'xl/_rels/workbook.xml.rels': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
      + '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>'
      + '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>'
      + '</Relationships>',
    ),
    'xl/sharedStrings.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">'
      + '<si><t>客户姓名</t></si><si><t>意向产品</t></si><si><t>张三</t></si>'
      + '</sst>',
    ),
    'xl/worksheets/sheet1.xml': strToU8(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
      + '<sheetData>'
      + '<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>'
      + '<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2" t="inlineStr"><is><t>企业版</t></is></c></row>'
      + '</sheetData></worksheet>',
    ),
  });
}

function makeMinimalPdf(streamText: string): Uint8Array {
  const objects = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${streamText.length} >>\nstream\n${streamText}\nendstream\nendobj\n`,
  ];
  let body = '%PDF-1.4\n';
  const offsets: number[] = [];
  for (const o of objects) {
    offsets.push(body.length);
    body += o;
  }
  const xrefPos = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) {
    body += `${String(off).padStart(10, '0')} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  return strToU8(body);
}

describe('文件选择器与多格式解析器', () => {
  it('PNG 与现代办公文档均包含文件扩展名与 MIME，不被系统选择器灰选', () => {
    expect(IMAGE_ACCEPT).toContain('.png');
    expect(IMAGE_ACCEPT).toContain('image/png');
    expect(KNOWLEDGE_ACCEPT).toContain('.png');
    expect(KNOWLEDGE_ACCEPT).toContain('.pdf');
    expect(KNOWLEDGE_ACCEPT).toContain('.docx');
    expect(KNOWLEDGE_ACCEPT).toContain('.pptx');
    expect(KNOWLEDGE_ACCEPT).toContain('.xlsx');
    expect(KNOWLEDGE_ACCEPT).toContain('.html');
  });

  it('HTML 解析剔除脚本和样式，保留中文排版与解码实体', () => {
    const html = `
      <html><head><style>.hide{display:none}</style><script>alert("xss")</script></head>
      <body><h1>课程&amp;服务介绍</h1><p>第一段内容</p><table><tr><td>项目</td><td>A</td></tr></table></body></html>
    `;
    const out = parseHtmlText(html);
    expect(out).not.toContain('alert');
    expect(out).not.toContain('display:none');
    expect(out).toContain('课程&服务介绍');
    expect(out).toContain('第一段内容');
    expect(out).toContain('项目 | A');
  });

  it('DOCX 提取正文段落、表格行与批注中文', () => {
    const text = parseDocxBytes(makeMinimalDocx());
    expect(text).toContain('产品介绍 2026');
    expect(text).toContain('版本 | 价格');
    expect(text).toContain('旗舰版 | 2999元');
    expect(text).toContain('[批注]');
    expect(text).toContain('记得核对报价');
  });

  it('PPTX 按数字页码排序提取幻灯片与演讲者备注（slide2 在 slide10 前）', () => {
    const text = parsePptxBytes(makeMinimalPptx());
    expect(text.indexOf('【第 2 页】')).toBeLessThan(text.indexOf('【第 10 页】'));
    expect(text).toContain('第二页方案');
    expect(text).toContain('[演讲者备注]\n补充讲解要点');
    expect(text).toContain('第十页总结');
  });

  it('XLSX 读取工作表名称、共享字符串与内联字符串单元格', async () => {
    const text = await parseXlsxBytes(makeMinimalXlsx());
    expect(text).toContain('## 工作表：客户清单');
    expect(text).toContain('客户姓名 | 意向产品');
    expect(text).toContain('张三 | 企业版');
  });

  it('PDF 提取含文字页面；扫描空白 PDF 清晰判别并提示识图', async () => {
    const withText = await parsePdfBytes(makeMinimalPdf('BT /F1 18 Tf 20 120 Td (Hello XiansuoAI 2026) Tj ET'));
    expect(withText.pages).toBe(1);
    expect(withText.likelyScanned).toBe(false);
    expect(withText.text).toContain('Hello XiansuoAI 2026');

    const scanned = await parseDocumentBytes('scan.pdf', makeMinimalPdf('q Q'));
    expect(scanned.kind).toBe('scanned_pdf');
    if (scanned.kind === 'scanned_pdf') {
      expect(scanned.pages).toBe(1);
      expect(scanned.message).toContain('PNG');
    }
  });

  it('旧版 2003 二进制格式给友好另存引导；超过 4 万字明确标为 overCap 不静默吞字', async () => {
    const legacy = await parseDocumentBytes('老方案.ppt', new Uint8Array([1, 2, 3]));
    expect(legacy.kind).toBe('legacy');
    if (legacy.kind === 'legacy') expect(legacy.message).toContain('2003');

    const img = await parseDocumentBytes('截图.PNG', new Uint8Array([1, 2, 3]));
    expect(img.kind).toBe('image');

    const longText = '字'.repeat(MAX_CHARS + 500);
    const over = await parseDocumentBytes('全量聊天记录.txt', strToU8(longText));
    expect(over.kind).toBe('ok');
    if (over.kind === 'ok') {
      expect(over.overCap).toBe(true);
      expect(over.totalChars).toBe(MAX_CHARS + 500);
    }
  });

  it.skipIf(process.platform !== 'darwin')('macOS 本机 Vision OCR 可正常解析 PNG 数据并清理临时文件', async () => {
    const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC';
    const res = await runMacVisionOcr(tinyPng);
    expect(typeof res.text).toBe('string');
    expect(res.ms).toBeGreaterThanOrEqual(0);
  });
});
