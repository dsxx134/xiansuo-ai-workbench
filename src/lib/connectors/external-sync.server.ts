// 三大外部记录源的统一只读拉取与同步（飞书妙记 / 腾讯会议 tmeet / 得到大脑 OAuth + 本机 Whisper 兜底）。
// 只读外部，不向外部平台回写任何数据。
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import type { Db } from '../caller.server';
import { serverAuthMode } from '../hosting';
import { KnowledgeRepository } from '../knowledge-store.server';
import { MAX_CHARS, cleanCategory } from '../knowledge';
import { log } from '../log.server';
import { childEnv, resolveBinaryPath, resolveExe, runAction, type CliResult } from './cli-runner.server';
import {
  ConnectorError,
  FEISHU,
  TMEET,
  WHISPER,
  actionOf,
  buildArgs,
  failTextFor,
  parseExternalSource,
  parseFeishuUrl,
  sourceKey,
  tmeetMinuteSource,
  tmeetRecordSource,
  whisperSource,
  type ConnectorId,
  type FailKind,
  type Failure,
} from './connector';
import {
  formatFeishuMinuteDoc,
  formatTmeetMinuteDoc,
  formatTmeetParagraphs,
  formatTmeetRecordDoc,
  isTmeetEmptyTranscriptError,
  parseTmeetStatusText,
  type TmeetTranscriptParagraph,
} from './external-format';
import { FeishuError, readFeishu } from './feishu.server';
import {
  GetnoteClientError,
  clearGetnoteCredentials,
  getGetnoteNoteDetail,
  listGetnoteNotes as listGetnoteNotesClient,
  pollGetnoteDeviceAuth,
  resolveGetnoteCred,
  saveGetnoteCredentials,
  startGetnoteDeviceAuth,
  type GetnoteListItem,
} from './getnote-client.server';

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const parseJsonSafe = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };
const str = (o: Obj, ...keys: string[]): string => {
  for (const k of keys) {
    const v = o[k];
    if (typeof v === 'string' && v) return v;
    if (typeof v === 'number') return String(v);
  }
  return '';
};
const list = (o: Obj, ...keys: string[]): Obj[] => {
  for (const k of keys) {
    const v = o[k];
    if (Array.isArray(v)) return v.filter(isObj);
  }
  return [];
};
const dataOf = (r: CliResult): Obj => {
  const j = parseJsonSafe(r.stdout);
  if (!isObj(j)) return {};
  return isObj(j['data']) ? j['data'] : j;
};

export interface ConnectorProblem {
  kind: FailKind;
  message: string;
}

export class ExternalSyncError extends ConnectorError {
  constructor(
    kind: FailKind,
    message: string,
    connectorId: ConnectorId = 'tmeet',
  ) {
    super(connectorId, kind, message);
  }
}

function throwCliFailure(title: string, f?: Failure): never {
  const kind = f?.kind ?? 'other';
  if (kind === 'scope' && f?.scopes.length) {
    throw new ExternalSyncError(kind, `${failTextFor(title, kind)}（缺：${f.scopes.slice(0, 5).join('、')}）`);
  }
  throw new ExternalSyncError(kind, failTextFor(title, kind));
}

export interface ExternalSavedDoc {
  source: string;
  title: string;
  fullText: string;
}

export interface ExternalSaveResult {
  id: string;
  title: string;
  source: string;
  updated: boolean;
  overCap: boolean;
  totalChars: number;
  fullText?: string | undefined;
}

const SPLIT_TEXT_CAP = 2_000_000;

export async function saveExternalDocs(
  db: Db,
  userId: string,
  docs: ExternalSavedDoc[],
  defaultCategory: string,
  opts?: { skipMirror?: boolean },
): Promise<ExternalSaveResult[]> {
  const cleanDefaultCat = cleanCategory(defaultCategory);
  const prepared: {
    source: string;
    title: string;
    content: string;
    overCap: boolean;
    totalChars: number;
    fullText?: string | undefined;
  }[] = [];

  for (const d of docs) {
    const cleanTitle = d.title.replace(/\u0000/g, '').trim().slice(0, 120) || '外部同步资料';
    const cleanFull = d.fullText.replace(/\u0000/g, '').trim();
    if (!cleanFull) continue;
    const overCap = cleanFull.length > MAX_CHARS;
    prepared.push({
      source: d.source,
      title: cleanTitle,
      content: cleanFull.slice(0, MAX_CHARS),
      overCap,
      totalChars: cleanFull.length,
      ...(overCap ? { fullText: cleanFull.slice(0, SPLIT_TEXT_CAP) } : {}),
    });
  }
  if (!prepared.length) return [];

  const metaBySource = new Map(prepared.map((p) => [p.source, p]));
  const saved = await KnowledgeRepository.saveBatch(
    db,
    userId,
    prepared.map((p) => ({
      kind: 'knowledge' as const,
      category: cleanDefaultCat,
      title: p.title,
      content: p.content,
      source: p.source,
      path: '',
    })),
    {
      dedupeBySource: true,
      skipMirror: opts?.skipMirror,
    },
  );

  return saved.items.map((item) => {
    const meta = metaBySource.get(item.source);
    return {
      id: item.id,
      title: item.title,
      source: item.source,
      updated: item.updated,
      overCap: meta?.overCap ?? false,
      totalChars: meta?.totalChars ?? 0,
      ...(meta?.fullText ? { fullText: meta.fullText } : {}),
    };
  });
}

// ── 状态总览 ──
export interface ExternalSyncStatus {
  isLocal: boolean;
  feishuMinutes: { ready: boolean; hasMinutesScope: boolean; user: string; step: string };
  tmeet: { installed: boolean; loggedIn: boolean; user: string; tokenExpired: boolean; refreshValid: boolean };
  getnote: { connected: boolean; source: 'saved' | 'env' | 'cli' | 'none'; clientIdMasked: string };
  whisper: { available: boolean };
}

export async function getExternalSyncStatus(): Promise<ExternalSyncStatus> {
  const isLocal = serverAuthMode() === 'local';
  const [feishu, tmeetVer, getnoteCred, whisperPath] = await Promise.all([
    import('./feishu.server').then((m) => m.feishuStatus()).catch(() => ({ step: 'install' as const, version: '', user: '', areas: [] })),
    runAction(TMEET, 'version').catch(() => ({ ok: false, stdout: '', stderr: '', exitCode: null, ms: 0 })),
    resolveGetnoteCred().catch(() => null),
    isLocal ? resolveBinaryPath('whisper', 'WHISPER_PATH').catch(() => null) : Promise.resolve(null),
  ]);

  const hasMinutesScope = feishu.areas.some((a) => a.id === 'minutes' && a.ok);

  let tmeet = { installed: tmeetVer.ok, loggedIn: false, user: '', tokenExpired: true, refreshValid: false };
  if (tmeetVer.ok) {
    const st = await runAction(TMEET, 'status').catch(() => ({ ok: false, stdout: '', stderr: '', exitCode: null, ms: 0 }));
    const parsed = parseTmeetStatusText(`${st.stdout}\n${st.stderr}`);
    tmeet = { installed: true, ...parsed };
  }

  return {
    isLocal,
    feishuMinutes: {
      ready: feishu.step === 'ready',
      hasMinutesScope,
      user: feishu.user,
      step: feishu.step,
    },
    tmeet,
    getnote: {
      connected: !!getnoteCred,
      source: getnoteCred?.source ?? 'none',
      clientIdMasked: getnoteCred ? `${getnoteCred.clientId.slice(0, 8)}…` : '',
    },
    whisper: { available: !!whisperPath },
  };
}

// ── 1. 飞书妙记 ──
export interface FeishuMinuteItem {
  token: string;
  sourceKey: string;
  title: string;
  meta: string;
  url: string;
}

function isoDateDaysAgo(days: number): string {
  const d = new Date(Date.now() - days * 86_400_000);
  return d.toISOString().slice(0, 10);
}

export async function listFeishuMinutes(input: { query?: string; url?: string }): Promise<FeishuMinuteItem[]> {
  if (input.url?.trim()) {
    const ref = parseFeishuUrl(input.url.trim());
    if (!ref || ref.type !== 'minute') throw new ExternalSyncError('notfound', '请贴一条有效的飞书妙记链接（/minutes/...）');
    const r = await runAction(FEISHU, 'minutes-get', { token: ref.token });
    if (!r.ok) throwCliFailure('飞书妙记', r.failure);
    const m = dataOf(r)['minute'];
    const minute = isObj(m) ? m : {};
    return [{
      token: ref.token,
      sourceKey: sourceKey({ type: 'minute', token: ref.token }),
      title: str(minute, 'title') || `飞书妙记 ${ref.token}`,
      meta: str(minute, 'url'),
      url: str(minute, 'url') || input.url.trim(),
    }];
  }

  const q = (input.query ?? '').trim().slice(0, 50);
  const start = isoDateDaysAgo(29);
  const end = isoDateDaysAgo(0);
  const map = new Map<string, FeishuMinuteItem>();

  const queries: Record<string, string>[] = q
    ? [{ query: q }]
    : [{ owner: 'me', start, end }, { participant: 'me', start, end }];

  for (const params of queries) {
    const r = await runAction(FEISHU, 'minutes-search', params, { limit: 1024 * 1024 });
    if (!r.ok) throwCliFailure('飞书妙记', r.failure);
    const d = dataOf(r);
    for (const item of list(d, 'items')) {
      const token = str(item, 'token', 'minute_token').toLowerCase();
      if (!/^[a-z0-9]{5,80}$/.test(token) || map.has(token)) continue;
      const disp = str(item, 'display_info');
      const firstLine = disp.split('\n')[0]?.replace(/<[^>]+>/g, '').trim() ?? '';
      const metaObj = isObj(item['meta_data']) ? item['meta_data'] : {};
      const desc = str(metaObj, 'description');
      const url = str(metaObj, 'app_link');
      map.set(token, {
        token,
        sourceKey: sourceKey({ type: 'minute', token }),
        title: firstLine || `飞书妙记 ${token}`,
        meta: desc,
        url,
      });
    }
  }
  return [...map.values()].slice(0, 40);
}

export async function readFeishuMinute(token: string, hintTitle = ''): Promise<ExternalSavedDoc> {
  const cleanToken = token.trim().toLowerCase();
  if (!/^[a-z0-9]{5,80}$/.test(cleanToken)) {
    throw new ExternalSyncError('notfound', '飞书妙记编号格式无效');
  }
  const tmpDir = await mkdtemp(join(tmpdir(), 'xiansuo-lmin-'));
  try {
    const r = await runAction(
      FEISHU,
      'minutes-detail',
      { token: cleanToken, outdir: 'out' },
      { cwd: tmpDir, limit: 2 * 1024 * 1024 },
    );
    if (!r.ok) throwCliFailure('飞书妙记', r.failure);
    const d = dataOf(r);
    const first = list(d, 'minutes')[0] ?? d;
    const artifacts = isObj(first['artifacts']) ? first['artifacts'] : {};
    const title = str(first, 'title') || hintTitle;
    const summary = str(artifacts, 'summary');
    const keywords = Array.isArray(artifacts['keywords']) ? artifacts['keywords'].map(String).filter(Boolean) : [];
    const todos = Array.isArray(artifacts['todos'])
      ? artifacts['todos'].map((t) => (typeof t === 'string' ? t : isObj(t) ? str(t, 'title', 'content', 'summary') : '')).filter(Boolean)
      : [];
    const chapters = Array.isArray(artifacts['chapters'])
      ? artifacts['chapters'].filter(isObj).map((c) => ({ title: str(c, 'title', 'summary'), start_time: str(c, 'start_time') }))
      : [];

    let transcript = '';
    const relPath = str(artifacts, 'transcript_file');
    if (relPath) {
      const resolved = resolve(tmpDir, relPath);
      if (resolved.startsWith(resolve(tmpDir) + sep)) {
        transcript = await readFile(resolved, 'utf8').catch(() => '');
      }
    }

    const formatted = formatFeishuMinuteDoc({
      token: cleanToken,
      title,
      summary,
      todos,
      chapters,
      keywords,
      transcript,
    });
    return {
      source: sourceKey({ type: 'minute', token: cleanToken }),
      title: formatted.title,
      fullText: formatted.content,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ── 2. 腾讯会议（tmeet）──
export async function startTmeetLogin(): Promise<{ url: string }> {
  const { spawn } = await import('node:child_process');
  const { open: openFile } = await import('node:fs/promises');
  const exe = await resolveExe(TMEET);
  if (!exe) throw new ExternalSyncError('missing', failTextFor('腾讯会议', 'missing'));
  const logFile = join(tmpdir(), 'xiansuo-tmeet-login.log');
  const fh = await openFile(logFile, 'w', 0o600);
  const child = spawn(exe, buildArgs(actionOf(TMEET, 'login'), {}), {
    shell: false,
    windowsHide: true,
    stdio: ['ignore', fh.fd, fh.fd],
    env: await childEnv(TMEET),
  });
  const timer = setTimeout(() => child.kill(), 5 * 60_000);
  child.on('exit', () => { clearTimeout(timer); void fh.close().catch(() => undefined); });
  child.on('error', () => { clearTimeout(timer); void fh.close().catch(() => undefined); });

  const linkRe = /https:\/\/[^\s"']+/;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    const text = await readFile(logFile, 'utf8').catch(() => '');
    if (/user has been initialized/i.test(text)) {
      throw new ExternalSyncError('other', '当前电脑已登录腾讯会议，点「重新检测」即可');
    }
    const url = linkRe.exec(text)?.[0];
    if (url) return { url };
  }
  throw new ExternalSyncError('other', '没有取到腾讯会议授权链接，可在终端运行 tmeet auth login');
}

export interface TmeetListItem {
  id: string;
  itemKind: 'record' | 'minute';
  sourceKey: string;
  title: string;
  meta: string;
  startTime: string;
  durationSeconds: number;
  hasTranscript: boolean;
}

export async function listTmeetRecords(input: {
  query?: string;
  mode: 'record' | 'minute';
}): Promise<TmeetListItem[]> {
  const q = (input.query ?? '').trim().slice(0, 50);
  if (input.mode === 'minute') {
    const r = await runAction(TMEET, 'minutes-search', q ? { query: q } : {}, { limit: 1024 * 1024 });
    if (!r.ok) throwCliFailure('腾讯会议', r.failure);
    const d = dataOf(r);
    return list(d, 'minutes').map((m) => {
      const minuteId = str(m, 'minute_id');
      return {
        id: minuteId,
        itemKind: 'minute' as const,
        sourceKey: tmeetMinuteSource(minuteId),
        title: str(m, 'subject') || `腾讯会议元宝纪要 ${minuteId}`,
        meta: [str(m, 'minute_start_time').slice(0, 16), '元宝纪要（仅摘要）'].filter(Boolean).join(' · '),
        startTime: str(m, 'minute_start_time'),
        durationSeconds: 0,
        hasTranscript: false,
      };
    }).filter((x) => x.id);
  }

  const r = await runAction(
    TMEET,
    'record-search',
    q ? { query: q, field: 'all' } : {},
    { limit: 1024 * 1024 },
  );
  if (!r.ok) throwCliFailure('腾讯会议', r.failure);
  const d = dataOf(r);
  // 实测 tmeet record search 返回的是 data.records[]
  return list(d, 'records', 'record_meetings').map((rec) => {
    const fileId = str(rec, 'record_file_id');
    const title = str(rec, 'subject', 'file_name') || `腾讯会议录制 ${fileId}`;
    const startTime = str(rec, 'record_start_time', 'meeting_start_time');
    const dur = typeof rec['duration_seconds'] === 'number' ? rec['duration_seconds'] : 0;
    const creator = str(rec, 'creator_name');
    const state = str(rec, 'transcript_state');
    return {
      id: fileId,
      itemKind: 'record' as const,
      sourceKey: tmeetRecordSource(fileId),
      title,
      meta: [startTime.slice(0, 16), dur > 0 ? `${Math.max(1, Math.round(dur / 60))}分钟` : '', creator, state].filter(Boolean).join(' · '),
      startTime,
      durationSeconds: dur,
      hasTranscript: rec['has_transcript_content'] === true,
    };
  }).filter((x) => x.id);
}

export async function readTmeetRecord(
  recordFileId: string,
  meta: { title?: string; startTime?: string; durationSeconds?: number } = {},
): Promise<ExternalSavedDoc> {
  const cleanId = recordFileId.trim();
  let minutesText = '';
  let todos: string[] = [];

  const minRes = await runAction(TMEET, 'record-minutes', { file: cleanId }, { limit: 1024 * 1024 });
  if (minRes.ok) {
    const md = dataOf(minRes);
    const mm = isObj(md['meeting_minute']) ? md['meeting_minute'] : {};
    minutesText = str(mm, 'minute');
    if (Array.isArray(mm['todos'])) {
      todos = mm['todos']
        .map((t) => (typeof t === 'string' ? t : isObj(t) ? str(t, 'content', 'title') : ''))
        .filter(Boolean);
    }
  } else if (!isTmeetEmptyTranscriptError(`${minRes.stdout}\n${minRes.stderr}`)) {
    throwCliFailure('腾讯会议', minRes.failure);
  }

  let transcriptText = '';
  let transcriptComplete: boolean | undefined;

  const paraRes = await runAction(TMEET, 'record-paragraphs', { file: cleanId }, { limit: 1024 * 1024 });
  if (paraRes.ok) {
    const pids = list(dataOf(paraRes), 'pids').map((p) => str(p, 'pid')).filter(Boolean);
    if (pids.length) {
      const collected: TmeetTranscriptParagraph[] = [];
      const BATCH = 80;
      for (let offset = 0; offset < pids.length && offset < 1200; offset += BATCH) {
        const startPid = pids[offset];
        if (!startPid) break;
        const tr = await runAction(
          TMEET,
          'record-transcript',
          { file: cleanId, pid: startPid, limit: String(BATCH) },
          { limit: 2 * 1024 * 1024 },
        );
        if (!tr.ok) {
          if (isTmeetEmptyTranscriptError(`${tr.stdout}\n${tr.stderr}`)) break;
          throwCliFailure('腾讯会议', tr.failure);
        }
        const td = dataOf(tr);
        const mins = isObj(td['minutes']) ? td['minutes'] : {};
        if (typeof mins['is_transcripts_complete'] === 'boolean') {
          transcriptComplete = mins['is_transcripts_complete'];
        }
        const batchParas = Array.isArray(mins['paragraphs']) ? (mins['paragraphs'] as TmeetTranscriptParagraph[]) : [];
        collected.push(...batchParas);
        if (td['more'] === false) break;
      }
      transcriptText = formatTmeetParagraphs(collected);
    }
  } else if (!isTmeetEmptyTranscriptError(`${paraRes.stdout}\n${paraRes.stderr}`)) {
    throwCliFailure('腾讯会议', paraRes.failure);
  }

  const formatted = formatTmeetRecordDoc({
    recordFileId: cleanId,
    title: meta.title,
    startTime: meta.startTime,
    durationSeconds: meta.durationSeconds,
    minutesText,
    todos,
    transcriptText,
    transcriptComplete,
  });

  return {
    source: tmeetRecordSource(cleanId),
    title: formatted.title,
    fullText: formatted.content,
  };
}

export async function readTmeetMinute(minuteId: string, hintTitle = ''): Promise<ExternalSavedDoc> {
  const cleanId = minuteId.trim();
  const r = await runAction(TMEET, 'minutes-get', { minute: cleanId }, { limit: 1024 * 1024 });
  if (!r.ok) throwCliFailure('腾讯会议', r.failure);
  const first = list(dataOf(r), 'minutes')[0] ?? {};
  const points = Array.isArray(first['summary_points'])
    ? first['summary_points'].map((p) => (typeof p === 'string' ? p : isObj(p) ? str(p, 'content', 'summary') : '')).filter(Boolean)
    : [];
  const todos = Array.isArray(first['todos'])
    ? first['todos'].map((t) => (typeof t === 'string' ? t : isObj(t) ? str(t, 'content', 'title') : '')).filter(Boolean)
    : [];
  const formatted = formatTmeetMinuteDoc({
    minuteId: cleanId,
    title: str(first, 'subject') || hintTitle,
    createdAt: str(first, 'created_at'),
    overview: str(first, 'overview'),
    summaryPoints: points,
    todos,
  });
  return {
    source: tmeetMinuteSource(cleanId),
    title: formatted.title,
    fullText: formatted.content,
  };
}

// ── 3. 得到大脑 / Get笔记官方 OAuth & OpenAPI（统一委托 getnote-client.server.ts）──
export {
  clearGetnoteCredentials,
  pollGetnoteDeviceAuth,
  saveGetnoteCredentials,
  startGetnoteDeviceAuth,
  type GetnoteListItem,
};

export async function listGetnoteNotes(input: { query?: string; cursor?: string }): Promise<{ items: GetnoteListItem[]; nextCursor: string }> {
  try {
    const res = await listGetnoteNotesClient(input);
    return { items: res.items, nextCursor: res.nextCursor };
  } catch (e) {
    if (e instanceof GetnoteClientError) throw new ExternalSyncError(e.kind, e.message);
    throw e;
  }
}

export async function readGetnoteNote(noteId: string, hintTitle = ''): Promise<ExternalSavedDoc> {
  try {
    const detail = await getGetnoteNoteDetail(noteId, hintTitle);
    return {
      source: detail.source,
      title: detail.title,
      fullText: detail.content,
    };
  } catch (e) {
    if (e instanceof GetnoteClientError) throw new ExternalSyncError(e.kind, e.message);
    throw e;
  }
}

// ── 4. 本机 Whisper 离线音频转写兜底 ──
const ALLOWED_AUDIO_EXT = new Set(['mp3', 'm4a', 'wav', 'mp4', 'ogg', 'webm']);
const ALLOWED_WHISPER_MODELS = new Set(['tiny', 'base', 'small']);

export async function transcribeLocalAudio(input: {
  fileName: string;
  base64: string;
  model: string;
}): Promise<ExternalSavedDoc> {
  if (serverAuthMode() !== 'local') {
    throw new Error('仅本机版支持调用离线 Whisper 语音转写');
  }
  const exe = await resolveBinaryPath('whisper', 'WHISPER_PATH');
  if (!exe) {
    throw new Error('这台机器上还没找到 whisper 命令行工具');
  }
  const sanitizedRaw = input.fileName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, '_').replace(/^[-@]+/, '').slice(0, 100);
  const cleanName = sanitizedRaw || 'audio.mp3';
  const ext = cleanName.split('.').pop()?.toLowerCase() ?? '';
  if (!ALLOWED_AUDIO_EXT.has(ext)) {
    throw new Error('仅支持 .mp3 / .m4a / .wav / .mp4 / .ogg / .webm 音频文件');
  }
  const model = ALLOWED_WHISPER_MODELS.has(input.model) ? input.model : 'small';
  const bytes = Buffer.from(input.base64, 'base64');
  if (!bytes.length || bytes.length > 25 * 1024 * 1024) {
    throw new Error('音频文件为空或超过 25 MB 限制');
  }
  const hash = createHash('sha256').update(bytes).digest('hex').slice(0, 16);
  const tmpDir = await mkdtemp(join(tmpdir(), 'xiansuo-whisper-'));
  const audioPath = join(tmpDir, cleanName);
  try {
    await writeFile(audioPath, bytes);
    const r = await runAction(WHISPER, 'transcribe', { file: cleanName, model }, { cwd: tmpDir, limit: 1024 * 1024 });
    if (!r.ok) {
      if (r.failure?.kind === 'missing') throw new ExternalSyncError('missing', '这台机器上还没找到 whisper 命令行工具', 'whisper');
      throw new ExternalSyncError(r.failure?.kind ?? 'other', `本机语音转写失败：${(r.stderr || r.stdout || '请重试').slice(0, 200)}`, 'whisper');
    }
    const base = cleanName.replace(/\.[^.]+$/, '');
    const txt = (await readFile(join(tmpDir, `${base}.txt`), 'utf8').catch(() => '')).trim();
    if (!txt) throw new Error('语音转写结果为空，请确认录音中有清晰人声');
    log('info', 'whisper.transcribe_ok', { model, chars: txt.length });
    return {
      source: whisperSource(hash),
      title: `${base}（离线语音转写）`.slice(0, 120),
      fullText: txt,
    };
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

// ── 统一重新同步（支持所有外部连接器来源）──
export async function resyncExternalBySource(
  db: Db,
  userId: string,
  materialId: string,
): Promise<{ ok: true; value: ExternalSaveResult[] } | { ok: false; problem: ConnectorProblem }> {
  const row = await db
    .from('workbench_materials')
    .select('id,source,title')
    .eq('id', materialId)
    .eq('kind', 'knowledge')
    .is('deleted_at' as never, null)
    .limit(1);
  const m = (row.data as { id: string; source: string; title: string }[] | null)?.[0];
  const parsed = m ? parseExternalSource(m.source) : null;
  if (!m || !parsed) {
    throw new Error('这份资料不是外部连接器同步来的');
  }
  try {
    if (parsed.kind === 'feishu_doc') {
      const docs = await readFeishu(parsed.ref, m.title, parsed.part);
      const doc = docs.find((x) => x.source === m.source);
      if (!doc) return { ok: false, problem: { kind: 'notfound', message: failTextFor('飞书', 'notfound') } };
      return {
        ok: true,
        value: await saveExternalDocs(db, userId, [{ source: doc.source, title: doc.title, fullText: doc.content }], ''),
      };
    }
    if (parsed.kind === 'feishu_minute') {
      const doc = await readFeishuMinute(parsed.token, m.title);
      return { ok: true, value: await saveExternalDocs(db, userId, [doc], '') };
    }
    if (parsed.kind === 'tmeet_record') {
      const doc = await readTmeetRecord(parsed.recordFileId, { title: m.title });
      return { ok: true, value: await saveExternalDocs(db, userId, [doc], '') };
    }
    if (parsed.kind === 'tmeet_minute') {
      const doc = await readTmeetMinute(parsed.minuteId, m.title);
      return { ok: true, value: await saveExternalDocs(db, userId, [doc], '') };
    }
    if (parsed.kind === 'whisper') {
      return { ok: false, problem: { kind: 'other', message: '本机离线语音转写文件不支持重新同步' } };
    }
    const doc = await readGetnoteNote(parsed.noteId, m.title);
    return { ok: true, value: await saveExternalDocs(db, userId, [doc], '') };
  } catch (e) {
    if (e instanceof ConnectorError) {
      return { ok: false, problem: { kind: e.kind, message: e.message } };
    }
    if (e instanceof GetnoteClientError) {
      return { ok: false, problem: { kind: e.kind, message: e.message } };
    }
    throw e;
  }
}
