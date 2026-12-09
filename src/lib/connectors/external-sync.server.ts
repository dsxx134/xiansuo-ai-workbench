// 三大外部记录源的统一只读拉取与同步（飞书妙记 / 腾讯会议 tmeet / 得到大脑 OAuth + 本机 Whisper 兜底）。
// 只读外部，不向外部平台回写任何数据。
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import type { Db } from '../caller.server';
import { serverAuthMode } from '../hosting';
import { mirrorIfLocal } from '../kb-mirror.server';
import { MAX_CHARS, cleanCategory } from '../knowledge';
import { localConfigDir } from '../local-model-config.server';
import { log } from '../log.server';
import { childEnv, resolveBinaryPath, resolveExe, runAction, type CliResult } from './cli-runner.server';
import {
  FEISHU,
  TMEET,
  actionOf,
  buildArgs,
  failTextFor,
  getnoteSource,
  parseExternalSource,
  parseFeishuUrl,
  sourceKey,
  tmeetMinuteSource,
  tmeetRecordSource,
  whisperSource,
  type FailKind,
  type Failure,
} from './connector';
import { DEDAO_OPENAPI_BASE, formatGetnoteNote, parseGetnoteJson } from './dedao';
import {
  formatFeishuMinuteDoc,
  formatTmeetMinuteDoc,
  formatTmeetParagraphs,
  formatTmeetRecordDoc,
  isTmeetEmptyTranscriptError,
  parseTmeetStatusText,
  type TmeetTranscriptParagraph,
} from './external-format';
import { readFeishu } from './feishu.server';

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

export class ExternalSyncError extends Error {
  constructor(
    public kind: FailKind,
    message: string,
  ) {
    super(message);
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
): Promise<ExternalSaveResult[]> {
  const out: ExternalSaveResult[] = [];
  const cleanDefaultCat = cleanCategory(defaultCategory);
  for (const d of docs) {
    const cleanTitle = d.title.replace(/\u0000/g, '').trim().slice(0, 120) || '外部同步资料';
    const cleanFull = d.fullText.replace(/\u0000/g, '').trim();
    if (!cleanFull) continue;
    const overCap = cleanFull.length > MAX_CHARS;
    const storedContent = cleanFull.slice(0, MAX_CHARS);

    const old = await db
      .from('workbench_materials')
      .select('id')
      .eq('kind', 'knowledge')
      .eq('source', d.source)
      .is('deleted_at' as never, null)
      .limit(1);
    const existingId = (old.data as { id: string }[] | null)?.[0]?.id;

    if (existingId) {
      const r = await db
        .from('workbench_materials')
        .update({ title: cleanTitle, content: storedContent, updated_at: new Date().toISOString() })
        .eq('id', existingId);
      if (r.error) throw new Error('资料更新失败，请重试');
      out.push({
        id: existingId,
        title: cleanTitle,
        source: d.source,
        updated: true,
        overCap,
        totalChars: cleanFull.length,
        ...(overCap ? { fullText: cleanFull.slice(0, SPLIT_TEXT_CAP) } : {}),
      });
    } else {
      const r = await db
        .from('workbench_materials')
        .insert({
          owner_id: userId,
          kind: 'knowledge',
          category: cleanDefaultCat,
          title: cleanTitle,
          content: storedContent,
          source: d.source,
          path: '',
        })
        .select('id')
        .single();
      if (r.error) throw new Error('资料保存失败，请重试');
      out.push({
        id: (r.data as { id: string }).id,
        title: cleanTitle,
        source: d.source,
        updated: false,
        overCap,
        totalChars: cleanFull.length,
        ...(overCap ? { fullText: cleanFull.slice(0, SPLIT_TEXT_CAP) } : {}),
      });
    }
  }
  if (out.length) await mirrorIfLocal(db, userId);
  return out;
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

// ── 3. 得到大脑 / Get笔记官方 OAuth & OpenAPI ──
const GETNOTE_PUBLIC_CLIENT_ID = 'cli_a1b2c3d4e5f6789012345678abcdef90';
interface GetnoteCred { clientId: string; apiKey: string; source: 'saved' | 'env' | 'cli' }

function getnoteAuthPath(): string {
  return join(localConfigDir(), 'getnote-auth.json');
}

async function resolveGetnoteCred(): Promise<GetnoteCred | null> {
  try {
    const raw = await readFile(getnoteAuthPath(), 'utf8');
    const j = parseJsonSafe(raw);
    if (isObj(j) && typeof j['apiKey'] === 'string' && j['apiKey'] && typeof j['clientId'] === 'string' && j['clientId']) {
      return { clientId: j['clientId'], apiKey: j['apiKey'], source: 'saved' };
    }
  } catch { /* 未保存 */ }

  const envKey = process.env['GETNOTE_API_KEY']?.trim() || process.env['DEDAO_OPENAPI_TOKEN']?.trim();
  const envClient = process.env['GETNOTE_CLIENT_ID']?.trim() || process.env['DEDAO_CLIENT_ID']?.trim() || GETNOTE_PUBLIC_CLIENT_ID;
  if (envKey) return { clientId: envClient, apiKey: envKey, source: 'env' };

  try {
    const raw = await readFile(join(homedir(), '.getnote', 'config.json'), 'utf8');
    const j = parseJsonSafe(raw);
    if (isObj(j) && typeof j['api_key'] === 'string' && j['api_key']) {
      return {
        clientId: str(j, 'client_id') || GETNOTE_PUBLIC_CLIENT_ID,
        apiKey: j['api_key'],
        source: 'cli',
      };
    }
  } catch { /* 无 CLI 配置 */ }
  return null;
}

export async function startGetnoteDeviceAuth(): Promise<{
  code: string;
  verificationUri: string;
  userCode: string;
  expiresIn: number;
  interval: number;
}> {
  const res = await fetch(`${DEDAO_OPENAPI_BASE}/open/api/v1/oauth/device/code`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: GETNOTE_PUBLIC_CLIENT_ID }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`发起得到大脑授权失败（HTTP ${res.status}）`);
  const j = parseJsonSafe(text);
  const d = isObj(j) && isObj(j['data']) ? j['data'] : isObj(j) ? j : {};
  const code = str(d, 'device_code', 'code');
  const verificationUri = str(d, 'verification_uri_complete', 'verification_uri');
  const userCode = str(d, 'user_code');
  if (!code || !verificationUri) throw new Error('得到大脑没有返回有效的授权地址');
  return {
    code,
    verificationUri,
    userCode,
    expiresIn: typeof d['expires_in'] === 'number' ? d['expires_in'] : 300,
    interval: typeof d['interval'] === 'number' ? d['interval'] : 5,
  };
}

export async function pollGetnoteDeviceAuth(deviceCode: string): Promise<{ status: 'pending' | 'ready' }> {
  const res = await fetch(`${DEDAO_OPENAPI_BASE}/open/api/v1/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      grant_type: 'device_code',
      device_code: deviceCode,
      client_id: GETNOTE_PUBLIC_CLIENT_ID,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  const j = parseJsonSafe(text);
  const obj = isObj(j) ? j : {};
  const d = isObj(obj['data']) ? obj['data'] : obj;
  const errCode = str(obj, 'error', 'error_code');
  if (errCode === 'authorization_pending' || errCode === 'slow_down' || (!res.ok && /pending|waiting/i.test(text))) {
    return { status: 'pending' };
  }
  if (!res.ok) {
    throw new Error(str(obj, 'error_description', 'message') || '得到大脑授权尚未通过或已过期，请重试');
  }
  const apiKey = str(d, 'api_key', 'access_token');
  const clientId = str(d, 'client_id') || GETNOTE_PUBLIC_CLIENT_ID;
  if (!apiKey) return { status: 'pending' };

  await saveGetnoteCredentials(clientId, apiKey);
  return { status: 'ready' };
}

export async function saveGetnoteCredentials(clientId: string, apiKey: string): Promise<void> {
  const p = getnoteAuthPath();
  await mkdir(dirname(p), { recursive: true, mode: 0o700 });
  await writeFile(p, JSON.stringify({ clientId: clientId.trim(), apiKey: apiKey.trim(), updatedAt: new Date().toISOString() }, null, 2), { mode: 0o600 });
  await chmod(p, 0o600).catch(() => undefined);
}

export async function clearGetnoteCredentials(): Promise<void> {
  await unlink(getnoteAuthPath()).catch(() => undefined);
}

async function getnoteFetch(pathAndQuery: string): Promise<Obj> {
  const cred = await resolveGetnoteCred();
  if (!cred) throw new ExternalSyncError('login', '得到大脑还没有连接授权，请先点击授权或填写 API Key');
  const res = await fetch(`${DEDAO_OPENAPI_BASE}${pathAndQuery}`, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${cred.apiKey}`,
      'x-client-id': cred.clientId,
      'content-type': 'application/json',
    },
    signal: AbortSignal.timeout(20_000),
  });
  const raw = await res.text();
  const parsed = parseGetnoteJson(raw);
  const obj = isObj(parsed) ? parsed : {};
  if (res.status === 401 || res.status === 403) {
    throw new ExternalSyncError('login', '得到大脑授权已失效，请重新连接授权');
  }
  if (res.status === 429 || obj['code'] === 10202) {
    throw new ExternalSyncError('other', '得到大脑接口请求太快（触发限流），请等几秒再试');
  }
  if (!res.ok) {
    throw new ExternalSyncError('other', str(obj, 'message') || `得到大脑读取失败（HTTP ${res.status}）`);
  }
  return isObj(obj['data']) ? obj['data'] : obj;
}

export interface GetnoteListItem {
  id: string;
  sourceKey: string;
  title: string;
  meta: string;
  noteType: string;
}

export async function listGetnoteNotes(input: { query?: string; cursor?: string }): Promise<{ items: GetnoteListItem[]; nextCursor: string }> {
  const qs = new URLSearchParams({ page_size: '20' });
  if (input.cursor?.trim()) qs.set('cursor', input.cursor.trim());
  const d = await getnoteFetch(`/open/api/v1/resource/note/list?${qs.toString()}`);
  const rows = list(d, 'list', 'items', 'notes');
  const q = (input.query ?? '').trim().toLowerCase();
  const items = rows
    .map((n) => {
      const id = str(n, 'note_id', 'id');
      const title = str(n, 'title') || str(n, 'preview').slice(0, 40) || `得到大脑笔记 ${id}`;
      const noteType = str(n, 'note_type', 'type');
      const created = str(n, 'created_at', 'updated_at').slice(0, 16);
      const preview = str(n, 'preview').slice(0, 80);
      return {
        id,
        sourceKey: getnoteSource(id),
        title,
        meta: [created, noteType, preview].filter(Boolean).join(' · '),
        noteType,
      };
    })
    .filter((x) => x.id && (!q || x.title.toLowerCase().includes(q) || x.meta.toLowerCase().includes(q)));

  return {
    items: items.slice(0, 40),
    nextCursor: str(d, 'next_cursor', 'cursor'),
  };
}

export async function readGetnoteNote(noteId: string, hintTitle = ''): Promise<ExternalSavedDoc> {
  const cleanId = noteId.trim();
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(cleanId)) {
    throw new ExternalSyncError('notfound', '笔记编号格式无效');
  }
  const d = await getnoteFetch(`/open/api/v1/resource/note/detail?id=${encodeURIComponent(cleanId)}`);
  const noteObj = isObj(d['note']) ? d['note'] : d;
  const formatted = formatGetnoteNote(noteObj, hintTitle || `得到大脑笔记 ${cleanId}`);
  return {
    source: getnoteSource(cleanId),
    title: formatted.title,
    fullText: formatted.content,
  };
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
  const cleanName = input.fileName.replace(/[^A-Za-z0-9._\-\u4e00-\u9fa5]/g, '_').slice(0, 100) || 'audio.mp3';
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
    const { execFile } = await import('node:child_process');
    await new Promise<void>((resolveRun, rejectRun) => {
      execFile(
        exe,
        [audioPath, '--model', model, '--language', 'Chinese', '--output_format', 'txt', '--output_dir', tmpDir],
        { shell: false, windowsHide: true, timeout: 180_000, maxBuffer: 1024 * 1024, encoding: 'utf8' },
        (err, _stdout, stderr) => {
          if (err) return rejectRun(new Error(`本机语音转写失败：${String(stderr || err.message).slice(0, 200)}`));
          resolveRun();
        },
      );
    });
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
    const doc = await readGetnoteNote(parsed.noteId, m.title);
    return { ok: true, value: await saveExternalDocs(db, userId, [doc], '') };
  } catch (e) {
    if (e instanceof ExternalSyncError) {
      return { ok: false, problem: { kind: e.kind, message: e.message } };
    }
    throw e;
  }
}
