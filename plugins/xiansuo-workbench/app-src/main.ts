import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

interface TaskRow {
  id: string;
  title: string;
  project?: string;
  priority?: string;
  status?: string;
  waiting_for?: string;
  sop?: string;
  sample?: boolean;
  steps_done?: number;
  steps_total?: number;
}

interface SopRow {
  id: string;
  title: string;
  status?: string;
  purpose?: string;
  version?: number;
}

interface KnowledgeRow {
  id: string;
  title: string;
  folder?: string;
  category?: string;
  chars?: number;
  snippet?: string;
  source?: string;
}

interface TuningRow {
  id?: string;
  rule: string;
  target?: string;
  status?: string;
  category?: string;
  said?: string;
}

interface ConflictRow {
  id?: string;
  topic?: string;
  status?: string;
  a?: { title?: string; quote?: string };
  b?: { title?: string; quote?: string };
}

interface PanelPayload {
  webUrl?: string;
  fetchedAt?: string;
  defaultTab?: 'tasks' | 'sops' | 'knowledge' | 'tuning';
  query?: string;
  tasks?: TaskRow[];
  sops?: SopRow[];
  knowledge?: KnowledgeRow[];
  tuning?: TuningRow[];
  conflicts?: ConflictRow[];
}

type TabKey = 'tasks' | 'sops' | 'knowledge' | 'tuning';

const app = new App({ name: 'Xiansuo Workbench Panel', version: '1.0.0' }, {});

let activeTab: TabKey = 'tasks';
let state: PanelPayload = { tasks: [], sops: [], knowledge: [], tuning: [], conflicts: [] };
let searchQuery = '';
let loading = true;
let captureOpen = false;
let captureMode: 'knowledge' | 'tuning' | 'task' = 'knowledge';
let captureBusy = false;
let toastText = '';
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function esc(v: unknown): string {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg: string) {
  toastText = msg;
  render();
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastText = '';
    render();
  }, 2600);
}

function caps() {
  const c = (app.getHostCapabilities() ?? {}) as Record<string, unknown>;
  return {
    canMessage: Boolean(c['message']),
    canContext: Boolean(c['updateModelContext']),
    canOpenLink: Boolean(c['openLinks']),
    canServerTools: Boolean(c['serverTools']),
  };
}

function extractToolJson(res: unknown): unknown {
  if (!res || typeof res !== 'object') return null;
  const r = res as { structuredContent?: unknown; content?: { type?: string; text?: string }[] };
  if (r.structuredContent !== undefined) return r.structuredContent;
  const txt = r.content?.find((b) => b?.type === 'text' && typeof b.text === 'string')?.text;
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return txt;
  }
}

function activeTasks(): TaskRow[] {
  const rank: Record<string, number> = { high: 0, medium: 1, low: 2 };
  return (state.tasks ?? [])
    .filter((t) => !t.sample && t.status !== 'done' && t.status !== 'canceled')
    .sort((a, b) => (rank[a.priority ?? 'medium'] ?? 1) - (rank[b.priority ?? 'medium'] ?? 1));
}

function pendingTuning(): TuningRow[] {
  return (state.tuning ?? []).filter((t) => t.status === 'pending' || !t.status);
}

function openConflicts(): ConflictRow[] {
  return (state.conflicts ?? []).filter((c) => c.status !== 'resolved' && c.status !== 'ignored');
}

async function refreshData(queryOverride?: string) {
  if (!caps().canServerTools) return;
  loading = true;
  render();
  try {
    const q = (queryOverride ?? searchQuery).trim();
    const res = await app.callServerTool({
      name: 'open_workbench_panel',
      arguments: {
        tab: activeTab,
        ...(q ? { query: q } : {}),
      },
    });
    const next = extractToolJson(res) as PanelPayload | null;
    if (next && typeof next === 'object') {
      state = { ...state, ...next };
    }
  } catch (e) {
    showToast(`刷新失败：${e instanceof Error ? e.message : '请重试'}`);
  } finally {
    loading = false;
    render();
  }
}

async function attachToChat(label: string, text: string) {
  if (!caps().canContext) {
    showToast('当前视图不支持附加到对话');
    return;
  }
  try {
    await app.updateModelContext({
      content: [
        {
          type: 'text',
          text,
          _meta: { 'com.google.antigravity/ui': { label } },
        } as never,
      ],
    });
    showToast(`✅ 已带进对话输入框：${label}`);
  } catch (e) {
    showToast(`附加失败：${e instanceof Error ? e.message : '未知错误'}`);
  }
}

async function sendToChat(prompt: string) {
  if (!caps().canMessage) {
    showToast('全局视图无关联对话，请从右侧栏打开使用');
    return;
  }
  try {
    await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: prompt }],
    });
    showToast('✅ 已发给左侧对话开始处理');
  } catch (e) {
    showToast(`发送失败：${e instanceof Error ? e.message : '未知错误'}`);
  }
}

async function submitQuickCapture(titleVal: string, bodyVal: string) {
  const content = bodyVal.trim();
  const title = titleVal.trim();
  if (!content) {
    showToast('请先写一句要记的内容');
    return;
  }
  captureBusy = true;
  render();
  try {
    const args =
      captureMode === 'knowledge'
        ? {
            summary: `轻看板随手记资料：${title || content.slice(0, 20)}`,
            knowledge_updates: [
              {
                mode: 'create',
                kind: 'knowledge',
                title: title || content.slice(0, 28),
                category: '随手记',
                content,
                source: 'Antigravity 轻看板随手记',
              },
            ],
          }
        : captureMode === 'tuning'
          ? {
              summary: `轻看板随手记偏好：${content.slice(0, 24)}`,
              tuning_notes: [
                {
                  target: 'preference',
                  signal: 'negative',
                  rule: content.slice(0, 500),
                  said: content,
                  rationale: title || '机主在 Antigravity 轻看板随手记录的工作偏好',
                  category: '沟通与写作偏好',
                },
              ],
            }
          : {
              summary: `轻看板新建任务：${title || content.slice(0, 24)}`,
              task_updates: [
                {
                  mode: 'create',
                  input: title ? `${title}\n${content}` : content,
                },
              ],
            };

    await app.callServerTool({ name: 'sync_workbench_delta', arguments: args });
    captureOpen = false;
    showToast('✅ 已同步工作台');
    await refreshData();
  } catch (e) {
    showToast(`写入失败：${e instanceof Error ? e.message : '请重试'}`);
  } finally {
    captureBusy = false;
    render();
  }
}

function renderCardActions(label: string, contextText: string, chatPrompt: string, chatBtnLabel: string): string {
  const c = caps();
  if (!c.canContext && !c.canMessage) return '';
  return `<div class="actions">
    ${c.canContext ? `<button class="mini" data-act="ctx" data-label="${esc(label)}" data-text="${esc(contextText)}">带进对话</button>` : ''}
    ${c.canMessage ? `<button class="mini primary" data-act="msg" data-prompt="${esc(chatPrompt)}">${esc(chatBtnLabel)}</button>` : ''}
  </div>`;
}

function renderBody(): string {
  if (loading && !(state.tasks?.length || state.sops?.length || state.knowledge?.length)) {
    return '<div class="empty">正在从线索 AI 工作台读取最新数据…</div>';
  }

  if (activeTab === 'tasks') {
    const list = activeTasks();
    if (!list.length) return '<div class="empty">当前没有待处理的活跃任务</div>';
    return list
      .slice(0, 25)
      .map((t) => {
        const pri = t.priority === 'high' ? '<span class="pill danger">高优</span>' : '';
        const proj = t.project ? `<span class="pill">${esc(t.project)}</span>` : '';
        const step = t.steps_total ? `<span class="muted">${t.steps_done ?? 0}/${t.steps_total} 步</span>` : '';
        const ctx = `工作台任务：${t.title}\n任务ID：${t.id}\n项目：${t.project || '未分组'}\n当前状态：${t.waiting_for || t.status || ''}`;
        const prompt = `请读取工作台任务「${t.title}」（task_id: ${t.id}）的完整上下文，给我核心结论和下一步建议。`;
        return `<article class="card">
          <div class="card-head">
            <div class="card-title">${esc(t.title)}</div>
            <div class="pills">${pri}${proj}</div>
          </div>
          <div class="meta">${esc(t.waiting_for || t.status || '进行中')} ${step}</div>
          ${renderCardActions(`任务：${t.title.slice(0, 18)}`, ctx, prompt, '让 AI 推进')}
        </article>`;
      })
      .join('');
  }

  if (activeTab === 'sops') {
    const list = state.sops ?? [];
    if (!list.length) return '<div class="empty">工作台里还没有业务 SOP</div>';
    return list
      .slice(0, 25)
      .map((s) => {
        const badge = s.status === 'fixed' ? '<span class="pill ok">已固化</span>' : '<span class="pill">试跑中</span>';
        const ctx = `业务 SOP：《${s.title}》（sop_id: ${s.id}，v${s.version ?? 1}）\n用途：${s.purpose || ''}`;
        const prompt = `请读取工作台 SOP《${s.title}》（id: ${s.id}），严格按步骤帮我起草今天的交付内容。`;
        return `<article class="card">
          <div class="card-head">
            <div class="card-title">${esc(s.title)}</div>
            <div class="pills">${badge}<span class="pill">v${s.version ?? 1}</span></div>
          </div>
          ${s.purpose ? `<div class="meta">${esc(s.purpose)}</div>` : ''}
          ${renderCardActions(`SOP：${s.title.slice(0, 18)}`, ctx, prompt, '按此 SOP 开工')}
        </article>`;
      })
      .join('');
  }

  if (activeTab === 'knowledge') {
    const list = state.knowledge ?? [];
    const searchBar = `<form id="kb-search" class="search-row">
      <input id="kb-q" type="search" value="${esc(searchQuery)}" placeholder="搜索知识库关键词（回车直查工作台）" />
      <button type="submit" class="mini primary">搜索</button>
      ${searchQuery ? '<button type="button" id="kb-clear" class="mini">清空</button>' : ''}
    </form>`;
    if (!list.length) return `${searchBar}<div class="empty">没有匹配的知识库资料</div>`;
    return (
      searchBar +
      list
        .slice(0, 30)
        .map((k) => {
          const folder = k.folder || k.category || '未分类';
          const ctx = `知识库资料：《${k.title}》（id: ${k.id}，目录：${folder}）${k.snippet ? `\n摘要：${k.snippet}` : ''}`;
          const prompt = `请先读取工作台知识库资料《${k.title}》（id: ${k.id}），再结合这份真源回答我接下来的问题。`;
          return `<article class="card">
            <div class="card-head">
              <div class="card-title">${esc(k.title)}</div>
              <div class="pills"><span class="pill">${esc(folder)}</span></div>
            </div>
            <div class="meta">${k.chars ? `${k.chars} 字` : ''}${k.snippet ? ` · ${esc(k.snippet.slice(0, 90))}` : ''}</div>
            ${renderCardActions(`资料：${k.title.slice(0, 18)}`, ctx, prompt, '读此资料')}
          </article>`;
        })
        .join('')
    );
  }

  const tuningList = pendingTuning();
  const conflictList = openConflicts();
  if (!tuningList.length && !conflictList.length) {
    return '<div class="empty">没有待处理的写作偏好或知识冲突，全部清爽 ✅</div>';
  }
  const blocks: string[] = [];
  if (conflictList.length) {
    blocks.push(`<div class="section-label">待对齐的知识冲突（${conflictList.length}）</div>`);
    for (const c of conflictList.slice(0, 10)) {
      blocks.push(`<article class="card warn">
        <div class="card-title">${esc(c.topic || '资料口径不一致')}</div>
        <div class="meta">A：${esc(c.a?.title || '')} vs B：${esc(c.b?.title || '')}</div>
      </article>`);
    }
  }
  if (tuningList.length) {
    blocks.push(`<div class="section-label">待过审的偏好与调优（${tuningList.length}）</div>`);
    for (const t of tuningList.slice(0, 15)) {
      blocks.push(`<article class="card">
        <div class="card-head">
          <div class="card-title">${esc(t.rule)}</div>
          <span class="pill">${esc(t.target || 'preference')}</span>
        </div>
        ${t.said ? `<div class="meta">原话：${esc(t.said.slice(0, 100))}</div>` : ''}
      </article>`);
    }
  }
  return blocks.join('');
}

function render() {
  const root = document.getElementById('app');
  if (!root) return;
  const c = caps();
  const tCount = activeTasks().length;
  const sCount = (state.sops ?? []).length;
  const kCount = (state.knowledge ?? []).length;
  const pCount = pendingTuning().length + openConflicts().length;

  root.innerHTML = `
    <header class="top">
      <div class="brand">
        <span class="logo">线</span>
        <span>线索 AI 轻看板</span>
      </div>
      <div class="top-actions">
        <button class="mini" id="btn-capture">${captureOpen ? '收起' : '+ 随手记'}</button>
        <button class="mini" id="btn-refresh" ${loading ? 'disabled' : ''}>${loading ? '刷新中…' : '刷新'}</button>
        ${c.canOpenLink && state.webUrl ? '<button class="mini" id="btn-web" title="打开完整网页工作台">网页 ↗</button>' : ''}
      </div>
    </header>
    ${
      captureOpen
        ? `<form id="capture-form" class="capture">
            <div class="seg">
              <button type="button" class="seg-btn ${captureMode === 'knowledge' ? 'active' : ''}" data-cm="knowledge">资料</button>
              <button type="button" class="seg-btn ${captureMode === 'tuning' ? 'active' : ''}" data-cm="tuning">偏好</button>
              <button type="button" class="seg-btn ${captureMode === 'task' ? 'active' : ''}" data-cm="task">任务</button>
            </div>
            <input id="cap-title" placeholder="${captureMode === 'tuning' ? '原因/场景（选填）' : '标题（选填）'}" />
            <textarea id="cap-body" rows="3" placeholder="粘贴新业务口径、改稿要求或临时待办，直接写入工作台"></textarea>
            <div class="actions">
              <button type="submit" class="mini primary" ${captureBusy ? 'disabled' : ''}>${captureBusy ? '写入中…' : '写入工作台'}</button>
            </div>
          </form>`
        : ''
    }
    <nav class="tabs">
      <button class="tab ${activeTab === 'tasks' ? 'active' : ''}" data-tab="tasks">待办 <span class="cnt">${tCount}</span></button>
      <button class="tab ${activeTab === 'sops' ? 'active' : ''}" data-tab="sops">SOP <span class="cnt">${sCount}</span></button>
      <button class="tab ${activeTab === 'knowledge' ? 'active' : ''}" data-tab="knowledge">知识库 <span class="cnt">${kCount}</span></button>
      <button class="tab ${activeTab === 'tuning' ? 'active' : ''}" data-tab="tuning">偏好/冲突 <span class="cnt">${pCount}</span></button>
    </nav>
    ${toastText ? `<div class="toast">${esc(toastText)}</div>` : ''}
    <main class="list">${renderBody()}</main>
  `;

  root.querySelectorAll<HTMLButtonElement>('[data-tab]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = btn.dataset['tab'] as TabKey;
      render();
    };
  });
  root.querySelectorAll<HTMLButtonElement>('[data-cm]').forEach((btn) => {
    btn.onclick = () => {
      captureMode = btn.dataset['cm'] as 'knowledge' | 'tuning' | 'task';
      render();
    };
  });
  const btnRefresh = document.getElementById('btn-refresh');
  if (btnRefresh) btnRefresh.onclick = () => void refreshData();
  const btnCapture = document.getElementById('btn-capture');
  if (btnCapture) btnCapture.onclick = () => { captureOpen = !captureOpen; render(); };
  const btnWeb = document.getElementById('btn-web');
  if (btnWeb && state.webUrl) {
    btnWeb.onclick = () => void app.openLink({ url: state.webUrl! });
  }
  const capForm = document.getElementById('capture-form');
  if (capForm) {
    capForm.onsubmit = (e) => {
      e.preventDefault();
      const titleEl = document.getElementById('cap-title') as HTMLInputElement | null;
      const bodyEl = document.getElementById('cap-body') as HTMLTextAreaElement | null;
      void submitQuickCapture(titleEl?.value ?? '', bodyEl?.value ?? '');
    };
  }
  const kbForm = document.getElementById('kb-search');
  if (kbForm) {
    kbForm.onsubmit = (e) => {
      e.preventDefault();
      const qEl = document.getElementById('kb-q') as HTMLInputElement | null;
      searchQuery = qEl?.value ?? '';
      void refreshData(searchQuery);
    };
  }
  const kbClear = document.getElementById('kb-clear');
  if (kbClear) {
    kbClear.onclick = () => {
      searchQuery = '';
      void refreshData('');
    };
  }
  root.querySelectorAll<HTMLButtonElement>('[data-act="ctx"]').forEach((btn) => {
    btn.onclick = () => void attachToChat(btn.dataset['label'] || '工作台条目', btn.dataset['text'] || '');
  });
  root.querySelectorAll<HTMLButtonElement>('[data-act="msg"]').forEach((btn) => {
    btn.onclick = () => void sendToChat(btn.dataset['prompt'] || '');
  });
}

app.ontoolinput = ({ arguments: args }) => {
  const a = (args ?? {}) as { tab?: TabKey; query?: string };
  if (a.tab && ['tasks', 'sops', 'knowledge', 'tuning'].includes(a.tab)) activeTab = a.tab;
  if (typeof a.query === 'string') searchQuery = a.query;
  loading = true;
  render();
};

app.ontoolresult = (result) => {
  const data = extractToolJson(result) as PanelPayload | null;
  if (data && typeof data === 'object') {
    state = { ...state, ...data };
    if (data.defaultTab) activeTab = data.defaultTab;
    if (typeof data.query === 'string') searchQuery = data.query;
  }
  loading = false;
  render();
};

app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function boot() {
  render();
  await app.connect();
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
}

void boot();
