// 双轨图片文字读取（多模态 AI 识图优先 + macOS 本机免费系统 Vision OCR 自动兜底）：
// 仅限服务端按需动态导入；macOS 本机兜底只在 AUTH_MODE=local 且运行在 darwin 时启用。
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { serverAuthMode } from './hosting';
import { log } from './log.server';
import { ModelError, askJson, type ModelImage } from './model.server';

const execFileAsync = promisify(execFile);

const SWIFT_VISION_SCRIPT = `
import Foundation
import Vision
import ImageIO

guard CommandLine.arguments.count > 1 else { exit(2) }
let url = URL(fileURLWithPath: CommandLine.arguments[1])
guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
  fputs("cannot_decode_image\\n", stderr)
  exit(1)
}
let req = VNRecognizeTextRequest()
req.recognitionLevel = .accurate
req.recognitionLanguages = ["zh-Hans", "en-US"]
req.usesLanguageCorrection = true
let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
try handler.perform([req])
let lines = (req.results ?? []).compactMap { $0.topCandidates(1).first?.string }
print(lines.joined(separator: "\\n"))
`.trim();

export function isMacLocalOcrAvailable(): boolean {
  return serverAuthMode() === 'local' && process.platform === 'darwin';
}

function decodeDataUrlImage(dataUrl: string): { ext: string; bytes: Buffer } {
  const m = /^data:image\/(png|jpe?g|webp|gif);base64,([A-Za-z0-9+/=]+)$/i.exec(dataUrl.trim());
  if (!m) throw new Error('图片格式无法识别，请上传 PNG、JPG、WebP 或 GIF 图片');
  const kind = m[1]!.toLowerCase();
  const ext = kind === 'jpeg' ? 'jpg' : kind;
  return { ext, bytes: Buffer.from(m[2]!, 'base64') };
}

export async function runMacVisionOcr(dataUrl: string): Promise<{ text: string; ms: number }> {
  if (process.platform !== 'darwin') {
    throw new Error('仅 macOS 支持系统本地文字识别（Vision OCR）');
  }
  const { ext, bytes } = decodeDataUrlImage(dataUrl);
  const workDir = join(tmpdir(), 'xiansuo-vision-ocr');
  await mkdir(workDir, { recursive: true, mode: 0o700 });
  const imgPath = join(workDir, `${randomUUID()}.${ext}`);
  const started = Date.now();
  try {
    await writeFile(imgPath, bytes, { mode: 0o600 });
    const { stdout } = await execFileAsync(
      '/usr/bin/swift',
      ['-e', SWIFT_VISION_SCRIPT, imgPath],
      { timeout: 15_000, maxBuffer: 2 * 1024 * 1024 },
    );
    const text = stdout.replace(/\u0000/g, '').trim();
    const ms = Date.now() - started;
    log('info', 'vision_ocr.mac_ok', { ms, chars: text.length });
    return { text, ms };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log('warn', 'vision_ocr.mac_failed', { error: msg.slice(0, 200) });
    throw new Error('本机系统文字识别暂未就绪，请检查图片是否损坏或先改用支持看图的模型');
  } finally {
    await rm(imgPath, { force: true }).catch(() => undefined);
  }
}

const posterOutput = z.object({
  title: z.string(),
  category: z.string(),
  content: z.string(),
  warnings: z.array(z.string()).catch([]).default([]),
});

const posterJson = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    category: { type: 'string', enum: ['产品', '客户常见顾虑', '案例', '其他'] },
    content: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'category', 'content', 'warnings'],
  additionalProperties: false,
};

const kbImageOutput = z.object({
  title: z.string(),
  content: z.string(),
  warnings: z.array(z.string()).catch([]).default([]),
});

const kbImageJson = {
  type: 'object',
  properties: {
    title: { type: 'string' },
    content: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } },
  },
  required: ['title', 'content', 'warnings'],
  additionalProperties: false,
};

export interface DualTrackImageResult {
  title: string;
  category: string;
  content: string;
  warnings: string[];
  engine: 'model' | 'macos_vision';
}

function inferTitleFromOcrText(text: string, fallbackName: string): string {
  const firstLine = text
    .split('\n')
    .map((x) => x.trim())
    .find((x) => x.length >= 2);
  if (firstLine) return firstLine.slice(0, 24);
  return fallbackName.replace(/\.[^.]+$/, '').slice(0, 60) || '图片资料';
}

export async function readImagesDualTrack(input: {
  images: ModelImage[];
  mode?: 'poster' | 'knowledge';
  note?: string;
}): Promise<DualTrackImageResult> {
  const mode = input.mode ?? 'knowledge';
  const note = (input.note ?? '').trim();
  try {
    if (mode === 'poster') {
      const out = await askJson({
        name: 'read_product_poster',
        schema: posterJson,
        parse: (v) => posterOutput.parse(v),
        system: '你在帮一人公司老板读取他上传的产品海报或业务介绍图片，整理成纯文字业务资料供他核对后保存。\n规则：\n1. title：18 字以内的资料标题（优先用海报主标题或产品名）。\n2. category：从「产品、客户常见顾虑、案例、其他」里选最贴切的一项。\n3. content：把图里出现的产品名称、核心卖点、面向人群、价格/规格、服务内容、时间/报名方式等事实完整、清楚地整理成纯文本（分段清晰，不使用 Markdown 符号）。开头第一行写「（以下内容由 AI 从产品海报图片读取，请核对）」。\n4. 严格只写图里真实出现的文字和数字，看不清或图里没写的一律不猜，把模糊或可能漏读的地方写进 warnings。\n5. 如果图片里几乎没有可读文字，在 warnings 里如实说明。',
        user: {
          图片数量: input.images.length,
          图片文件名: input.images.map((im) => im.name),
          ...(note ? { 老板补充说明: note } : {}),
        },
        images: input.images,
      });
      return {
        title: out.title.trim().slice(0, 120) || '产品海报资料',
        category: out.category,
        content: out.content.trim().slice(0, 40000),
        warnings: out.warnings.map((w) => w.trim()).filter(Boolean).slice(0, 6),
        engine: 'model',
      };
    }

    const out = await askJson({
      name: 'read_knowledge_image',
      schema: kbImageJson,
      parse: (v) => kbImageOutput.parse(v),
      system: '你在帮用户把直接上传进知识库的图片源文件（如产品海报、价格表、业务介绍图、聊天截图、资料页、白板、课件截图）精确转写成清晰完整的纯文字档案，供工作台 AI 和外部 AI 助手直接检索读取。\n规则：\n1. title：20 字以内简洁标题，准确概括图片主题或产品名称。\n2. content：完整忠实地提取图片中的所有文字、产品名、核心卖点、面向人群、价格/规格、服务内容、时间/日期与结构（分段清晰，不用多余修辞），严禁编造或脑补图里没有的数字与事实。\n3. 看不清或可能漏字的地方写入 warnings；如果图里几乎没有可读文字，请在 warnings 如实说明。',
      user: {
        图片数量: input.images.length,
        图片文件名: input.images.map((im) => im.name),
        ...(note ? { 补充说明: note } : {}),
      },
      images: input.images,
    });
    return {
      title: out.title.trim().slice(0, 120) || inferTitleFromOcrText(out.content, input.images[0]?.name ?? ''),
      category: '',
      content: out.content.trim().slice(0, 40000),
      warnings: out.warnings.map((w) => w.trim()).filter(Boolean).slice(0, 6),
      engine: 'model',
    };
  } catch (err) {
    // 只有本机 macOS 允许兜底；且只在模型明确报错（不支持看图/未配置/网络异常/模型调用失败）时降级到系统 Vision OCR。
    if (!isMacLocalOcrAvailable()) throw err;
    const reason = err instanceof ModelError ? err.message : '当前模型暂时无法识图';
    const parts: string[] = [];
    for (let i = 0; i < input.images.length; i += 1) {
      const im = input.images[i]!;
      const ocr = await runMacVisionOcr(im.dataUrl);
      if (ocr.text) {
        parts.push(input.images.length > 1 ? `【第 ${i + 1} 张：${im.name}】\n${ocr.text}` : ocr.text);
      }
    }
    const merged = parts.join('\n\n').trim();
    if (!merged) {
      return {
        title: input.images[0]?.name.replace(/\.[^.]+$/, '').slice(0, 60) || '图片资料',
        category: input.mode === 'poster' ? '其他' : '',
        content: '',
        warnings: [`${reason}；本机免费 Vision OCR 也未在图里识别出文字，请确认图片清晰度。`],
        engine: 'macos_vision',
      };
    }
    const prefix = input.mode === 'poster'
      ? '（以下文字由 macOS 本机免费系统 Vision OCR 提取，请核对补充）\n\n'
      : '';
    return {
      title: inferTitleFromOcrText(merged, input.images[0]?.name ?? ''),
      category: input.mode === 'poster' ? '其他' : '',
      content: `${prefix}${merged}`.slice(0, 40000),
      warnings: ['已自动改用 macOS 本机免费文字识别（Vision OCR）提取图片文字，如中英文空格或标点略有偏差可顺手微调。'],
      engine: 'macos_vision',
    };
  }
}
