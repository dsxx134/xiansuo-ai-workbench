// 知识库图片识图与识图能力探测：优先多模态模型，纯文本模型或离线时 macOS 自动走本机免费 Vision OCR 兜底。
import { createServerFn } from '@tanstack/react-start';
import { z } from 'zod';
import { requireUser } from './require-user';
import { imageRefSchema } from './workbench-engine';

export const extractKnowledgeImageFn = createServerFn({ method: 'POST' })
  .middleware([requireUser])
  .inputValidator((d) => z.object({ image: imageRefSchema, note: z.string().max(400).default('') }).parse(d))
  .handler(async ({ data }) => {
    const { readImagesDualTrack } = await import('./vision-ocr.server');
    return readImagesDualTrack({ images: [data.image], mode: 'knowledge', note: data.note });
  });

export const getVisionCapabilityFn = createServerFn({ method: 'GET' })
  .middleware([requireUser])
  .handler(async () => {
    const { serverAuthMode } = await import('./hosting');
    const { isMacLocalOcrAvailable } = await import('./vision-ocr.server');
    return {
      mode: serverAuthMode(),
      macOcrAvailable: isMacLocalOcrAvailable(),
    };
  });
