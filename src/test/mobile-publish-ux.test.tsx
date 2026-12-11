import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  imageRefToFile,
  parseImageDataUrl,
  safeImageFileName,
  saveImagesToDevice,
} from '@/lib/image-save';
import type { ImageRef, OutputItem, StepOutput } from '@/lib/workbench-engine';

const SAMPLE_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const SAMPLE_IMAGES: ImageRef[] = [
  { name: 'poster-day3.png', dataUrl: SAMPLE_PNG_DATA_URL },
  { name: 'scene-note.png', dataUrl: SAMPLE_PNG_DATA_URL },
];

const copyTextSpy = vi.fn(async (_text: string) => true);
const actSpy = vi.fn(async () => true);

vi.mock('@/lib/clipboard', () => ({
  copyText: (t: string) => copyTextSpy(t),
}));

vi.mock('@/hooks/use-bridge-takeover', () => ({
  useBridgeTakeover: () => ({
    activeJob: null,
    latestJob: null,
    cancelling: false,
    dispatchRevise: vi.fn(),
    cancel: vi.fn(),
  }),
}));

vi.mock('@/lib/workbench-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/workbench-store')>();
  return {
    ...actual,
    useWorkbench: () => ({
      userId: 'u-mobile-1',
      currentId: 'task-1',
      busy: false,
      demoMode: false,
      primaryEngine: { mode: 'builtin', strictNoFallback: false, deviceHostname: '', agentId: '', model: '', updatedAt: '' },
      task: {
        sample: false,
        status: 'waiting',
        steps: [{ id: 's-copy', title: '写成稿' }],
        playbookId: null,
        playbookTitle: '',
      },
      mask: (s: string) => s,
      act: actSpy,
      refresh: vi.fn(async () => {}),
      saveMemory: vi.fn(async () => true),
    }),
  };
});

import { HumanStepView } from '@/components/workbench/HumanStepView';
import { ItemCard } from '@/components/workbench/ItemCard';

describe('手机端图片保存工具（image-save.ts）', () => {
  const origUa = navigator.userAgent;
  const origShare = navigator.share;
  const origCanShare = navigator.canShare;

  afterEach(() => {
    Object.defineProperty(navigator, 'userAgent', { value: origUa, configurable: true });
    Object.defineProperty(navigator, 'share', { value: origShare, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: origCanShare, configurable: true });
    vi.restoreAllMocks();
  });

  it('正确解析 dataUrl 并生成带序号的安全图片文件名', () => {
    const parsed = parseImageDataUrl(SAMPLE_PNG_DATA_URL);
    expect(parsed).not.toBeNull();
    expect(parsed?.mime).toBe('image/png');
    expect(parsed?.bytes.length).toBeGreaterThan(10);

    expect(safeImageFileName('image.png', 'image/png', { index: 0, prefix: '今日朋友圈' })).toBe('今日朋友圈_01.png');
    expect(safeImageFileName('海报:终版.jpg', 'image/jpeg')).toBe('海报_终版.jpg');

    const file = imageRefToFile(SAMPLE_IMAGES[0]!, { index: 0, prefix: '朋友圈' });
    expect(file).not.toBeNull();
    expect(file?.name).toBe('poster-day3_01.png');
  });

  it('手机端支持 Web Share Level 2 时优先唤起系统分享面板存相册，用户取消静默返回 cancelled', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 Safari/604.1',
      configurable: true,
    });
    const shareMock = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'canShare', { value: () => true, configurable: true });
    Object.defineProperty(navigator, 'share', { value: shareMock, configurable: true });

    const res = await saveImagesToDevice(SAMPLE_IMAGES, { title: 'Day3朋友圈' });
    expect(res).toEqual({ outcome: 'shared', count: 2 });
    expect(shareMock).toHaveBeenCalledTimes(1);

    const abortErr = new Error('User cancelled');
    abortErr.name = 'AbortError';
    shareMock.mockRejectedValueOnce(abortErr);
    const cancelled = await saveImagesToDevice([SAMPLE_IMAGES[0]!]);
    expect(cancelled).toEqual({ outcome: 'cancelled', count: 0 });
  });

  it('微信内置浏览器无分享能力时返回 wechat_longpress 引导大图长按存相册', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) MicroMessenger/8.0.50 Mobile',
      configurable: true,
    });
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });

    const res = await saveImagesToDevice([SAMPLE_IMAGES[0]!]);
    expect(res).toEqual({ outcome: 'wechat_longpress', count: 1 });
  });

  it('桌面端回退到 Blob Object URL 下载并触发 a[download]', async () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0',
      configurable: true,
    });
    Object.defineProperty(navigator, 'share', { value: undefined, configurable: true });
    Object.defineProperty(navigator, 'canShare', { value: undefined, configurable: true });

    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-1');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const res = await saveImagesToDevice([SAMPLE_IMAGES[0]!], { title: '朋友圈' });
    expect(res).toEqual({ outcome: 'downloaded', count: 1 });
    expect(createUrl).toHaveBeenCalledTimes(1);
    expect(clickSpy).toHaveBeenCalledTimes(1);
  });
});

describe('手机端成稿发布闭环 UI（HumanStepView / ItemImages / ItemCard / ImagePreviewDialog）', () => {
  beforeEach(() => {
    copyTextSpy.mockClear();
    actSpy.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('HumanStepView 支持一键复制纯净正文（不含末尾发布备注）、点击缩略图全屏切图预览与保存', async () => {
    const output: StepOutput = {
      stepId: 's-copy',
      title: '今日朋友圈成稿',
      summary: '共 1 条',
      content: '',
      questions: [],
      edited: false,
      items: [
        {
          id: 'item-1',
          title: '14:00 产品圈｜实操预告',
          body: '今晚八点不讲概念，直接挑一件大家每周都在干的活跑出成品。\n\n建议发布时间：今天 14:00\n配图建议：附 Day3 直播海报\n写法：产品圈｜痛点前置\n口径核对：出自总课表',
          edited: false,
          ok: true,
          images: SAMPLE_IMAGES,
        },
      ],
    };

    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock-img');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    render(
      <HumanStepView
        kind="publish"
        decisionId="confirm-pub"
        option="confirm"
        output={output}
        from="写成稿"
      />,
    );

    // 1. 一键复制纯净文案（不含末尾发布时间/配图/写法/口径核对）
    const copyBtn = screen.getByTestId('deliverable-copy-btn');
    fireEvent.click(copyBtn);
    await waitFor(() => {
      expect(copyTextSpy).toHaveBeenCalledWith('今晚八点不讲概念，直接挑一件大家每周都在干的活跑出成品。');
    });
    expect(copyBtn.textContent).toContain('已复制文案');

    // 2. 一键保存卡片全部配图按钮可见
    const saveAllBtn = screen.getByTestId('deliverable-save-images-btn');
    expect(saveAllBtn.textContent).toContain('保存 2 张图');

    // 3. 点击第一张缩略图打开全屏大图预览，切换下一张并点「保存这张图」
    const thumbs = screen.getAllByTestId('item-image-preview-btn');
    expect(thumbs).toHaveLength(2);
    fireEvent.click(thumbs[0]!);

    const dialog = await screen.findByTestId('image-preview-dialog');
    expect(dialog).toBeTruthy();
    expect(screen.getByTestId('image-preview-counter').textContent).toContain('1 / 2');

    fireEvent.click(screen.getByTestId('image-preview-next'));
    expect(screen.getByTestId('image-preview-counter').textContent).toContain('2 / 2');

    fireEvent.click(screen.getByTestId('image-preview-save-one'));
    await waitFor(() => {
      expect(createUrl).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    });
  });

  it('ItemCard 在审稿与已完成态均提供「复制文案」与配图「一键保存 + 点击预览」', async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const item: OutputItem = {
      id: 'item-2',
      title: '17:00 认知圈｜删掉工具词',
      body: '把专业名词删掉后，报名从 2 个人涨到 18 个。\n\n---\n建议发布时间：今天 17:00\n配图建议：纯文或白板图',
      edited: false,
      ok: true,
      images: [SAMPLE_IMAGES[0]!],
    };

    render(
      <QueryClientProvider client={qc}>
        <ul>
          <ItemCard
            item={item}
            index={0}
            stepId="s-copy"
            canEdit={false}
            done
            single
            pics
          />
        </ul>
      </QueryClientProvider>,
    );

    fireEvent.click(screen.getByTestId('item-copy-btn'));
    await waitFor(() => {
      expect(copyTextSpy).toHaveBeenCalledWith('把专业名词删掉后，报名从 2 个人涨到 18 个。');
    });

    expect(screen.getByTestId('item-images-save-all').textContent).toContain('一键保存图片');
    fireEvent.click(screen.getByTestId('item-image-preview-btn'));
    expect(await screen.findByTestId('image-preview-dialog')).toBeTruthy();
  });
});
