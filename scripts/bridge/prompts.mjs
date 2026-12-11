// 线索 AI 工作台 · Bridge 提示词构造、安全策略与 Antigravity Neon 模型校验（零第三方依赖）
import {
  BLOCKER_TRIAGE_PROTOCOL,
  GOAL_LOOP_EXECUTION_PROTOCOL,
  GUARD,
  MAX_STEP_QUESTIONS,
  SKILL_REFERENCE_PATH_DECLARATION,
  STEP_QUESTION_PRECHECK_NOTE,
  STEP_RULES,
  STEP_SYSTEM_PROMPT,
  UNDERSTAND_SYSTEM_PROMPT,
  buildUnderstandSystemPrompt,
  truncateJsonLeaves,
} from '../../src/lib/ai-prompt-contracts.mjs';

export {
  BLOCKER_TRIAGE_PROTOCOL,
  GOAL_LOOP_EXECUTION_PROTOCOL,
  GUARD,
  MAX_STEP_QUESTIONS,
  SKILL_REFERENCE_PATH_DECLARATION,
  STEP_QUESTION_PRECHECK_NOTE,
  STEP_RULES,
  STEP_SYSTEM_PROMPT,
  UNDERSTAND_SYSTEM_PROMPT,
  buildUnderstandSystemPrompt,
  truncateJsonLeaves,
};

export const DEFAULT_NEON_MODEL = 'gemini-4-neon-xhigh';
export const FORBIDDEN_MODEL_RE = /(?:hydrogen|flash)/i;

export const SYSTEM_SAFETY_INSTRUCTIONS =
  `你是执行在机主本机上的自动化执行助手。严格遵守工作台安全边界：绝不代机主确认任务理解或步骤、绝不固化 SOP、绝不自动采纳调优、绝不未经机主确认对外发布、联系客户或资金支出；${GUARD} 目标优先与自主循环原则：${GOAL_LOOP_EXECUTION_PROTOCOL} ${BLOCKER_TRIAGE_PROTOCOL} 请按工作台任务要求直接给出结构化、可落地的结果。`;

const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeOriginKey(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase() === '127.0.0.1' || u.hostname === '[::1]' ? 'localhost' : u.hostname.toLowerCase();
    const port = u.port || (u.protocol === 'https:' ? '443' : '80');
    return `${u.protocol}//${host}:${port}`;
  } catch {
    return '';
  }
}

export function isSameWorkbenchOrigin(urlA, urlB) {
  const a = normalizeOriginKey(urlA);
  const b = normalizeOriginKey(urlB);
  return Boolean(a && b && a === b);
}

export function resolveBridgeDeliveryTarget({
  connBaseUrl = '',
  mcpBaseUrl = '',
  bridgeScriptPath = '',
  homeDir = '',
  jobId = '',
} = {}) {
  const cleanConn = String(connBaseUrl || '').trim().replace(/\/+$/, '');
  const cleanMcp = String(mcpBaseUrl || '').trim().replace(/\/+$/, '');
  const resultFile = homeDir && jobId ? `${String(homeDir).replace(/[\\/]+$/, '')}/jobs/${jobId}-result.json` : '';
  if (!cleanConn) {
    return {
      channel: 'mcp',
      mismatch: false,
      connBaseUrl: '',
      mcpBaseUrl: cleanMcp,
      bridgeScriptPath: String(bridgeScriptPath || ''),
      homeDir: String(homeDir || ''),
      jobId: String(jobId || ''),
      resultFile,
    };
  }
  const same = cleanMcp ? isSameWorkbenchOrigin(cleanConn, cleanMcp) : false;
  const useCli = Boolean(!same && bridgeScriptPath && homeDir && jobId);
  return {
    channel: useCli ? 'bridge_cli' : 'mcp',
    mismatch: !same,
    connBaseUrl: cleanConn,
    mcpBaseUrl: cleanMcp,
    bridgeScriptPath: String(bridgeScriptPath || ''),
    homeDir: String(homeDir || ''),
    jobId: String(jobId || ''),
    resultFile,
  };
}

function buildDeliveryInstructions({ kind, mcpAsync, deliveryTarget, job, context }) {
  const taskId = context?.task_id || job?.taskId || '';
  const rev = context?.revision;
  const stepId = context?.step?.id || context?.step_id || job?.stepId || '';
  const itemId = context?.item_id || '';
  const sourceBanner = deliveryTarget?.connBaseUrl ? `【来源工作台】${deliveryTarget.connBaseUrl}\n` : '';

  if (mcpAsync && deliveryTarget?.channel === 'bridge_cli') {
    const submitCmd = `node "${deliveryTarget.bridgeScriptPath}" submit --home "${deliveryTarget.homeDir}" --job "${deliveryTarget.jobId}" --file "${deliveryTarget.resultFile}"`;
    const failCmd = `node "${deliveryTarget.bridgeScriptPath}" fail --home "${deliveryTarget.homeDir}" --job "${deliveryTarget.jobId}" --message "<阻塞原因>"`;
    const warn = `⚠️ 重要：本任务来自 ${deliveryTarget.connBaseUrl}，但当前 xiansuo-ai MCP 指向 ${deliveryTarget.mcpBaseUrl || '其他工作台'}。请勿调用 xiansuo-ai MCP 读写或提交（会报「没找到这件事」），全部资料已完整放在上下文文件中。`;

    if (kind === 'task_understand') {
      return `${sourceBanner}${warn}\n【交回方式（必须遵守）】请把理解结果 JSON 写入 \`${deliveryTarget.resultFile}\`（格式：\`{"understanding":{"title":"...","goal":"...","known":[...],"known_basis":[...],"deliverables":[...],"playbook":null或ID,"adapt":false,"execution_mode":"sop"|"skill","sop_title":"...","sop_why":"...","steps":[...],"material_ids":[...],"ask_checks":[...],"question":null,"options":[]}}\`），然后执行：\n\`${submitCmd}\`\n仅在穷尽上下文与替代路径仍遇 L3 真阻塞（true_blocker）时执行（请写清已尝试路径 attempted_paths）：\n\`${failCmd}\`\n绝不代机主确认开始或固化 SOP。`;
    }
    if (kind === 'task_revise') {
      return `${sourceBanner}${warn}\n【交回方式（必须遵守）】交付前对照目标与红线自检 1 遍；请把改好的卡片 JSON 写入 \`${deliveryTarget.resultFile}\`（格式：\`{"summary":"改卡说明","items":[{"title":"卡片标题","body":"改后的完整正文"}]}\`），然后执行：\n\`${submitCmd}\`\n仅遇无法绕过的 L3 真阻塞（true_blocker）时执行：\`${failCmd}\`。`;
    }
    if (kind === 'chat_turn') {
      return `${sourceBanner}${warn}\n【回复交回方式（必须遵守）】请把回复 JSON 写入 \`${deliveryTarget.resultFile}\`（格式：\`{"chatReply":{"reply":"回复正文","suggestions":[...],"taskProposal":null}}\`），然后执行：\n\`${submitCmd}\`\n所有提案仅作展示、绝不代点确认。`;
    }
    return `${sourceBanner}${warn}\n【完成交回方式（必须遵守）】当前已由来源工作台预先认领这一步（task_id=${taskId}, step_id=${stepId}）。完成后请把成果 JSON 写入 \`${deliveryTarget.resultFile}\`（格式：\`{"title":"本步标题","summary":"一句话摘要","items":[{"title":"卡片标题","body":"完整正文","materialIds":[...]}],"questions":[...],"bypassed_paths":[...],"self_check_rounds":1}\`），然后执行：\n\`${submitCmd}\`\n遇到单点路径受阻优先自行绕路，仅在穷尽备选路径仍遇 L3 真阻塞（true_blocker）时执行（写明已尝试路径）：\`${failCmd}\`。绝不替机主点击确认、固化 SOP 或对外发布。`;
  }

  if (!mcpAsync) {
    if (kind === 'task_understand') {
      return `${sourceBanner}请先给出清晰的理解、已知信息（含依据 known_basis）、ask_checks、execution_mode、proposed_skills、待补问题和推荐步骤。`;
    }
    if (kind === 'task_revise') return `${sourceBanner}请直接输出修改后的完整卡片正文（交付前自行对照目标与红线复核 1 遍）。`;
    if (kind === 'chat_turn') return `${sourceBanner}请用简洁大白话回答机主的问题或给出方案建议。`;
    return `${sourceBanner}请直接给出清晰、可交付的执行结果正文（不要空话；如果有实际写入或变更的文件路径，请写明）。`;
  }

  if (kind === 'task_understand') {
    return `${sourceBanner}【交回方式（必须遵守）】任务已预先认领理解（task_id=${taskId}, revision=${rev}）。若缺上下文或单路检索受阻，可先调用只读 MCP 工具 list_capabilities（可传 failed_capability）发现全库检索与备选原子能力自行补齐，绝不轻易中止；分析完毕后请直接调用 xiansuo-ai MCP 工具 submit_task_understanding 提交理解、目标、已知清单（含 known_basis）、ask_checks、execution_mode、proposed_skills、material_ids 和 SOP 匹配/拟定；仅在穷尽可用路径仍遇 L3 真阻塞时调用 fail_task_work（务必传 blocker_tier: "true_blocker" 与 attempted_paths 说明已尝试过的路径）。绝不代机主确认开始或固化 SOP。`;
  }
  if (kind === 'task_revise') {
    return `${sourceBanner}【交回方式（必须遵守）】改稿前可按需调用 list_capabilities / search_knowledge 自查事实，交付前对照红线与改稿要求自检 1 遍；改好后请直接调用 xiansuo-ai MCP 工具 update_draft_item（task_id=${taskId}, revision=${rev}, step_id=${stepId}, item_id=${itemId}）更新卡片正文（如需换图/挂实拍截图或脑图，可直接传压缩后的 images 数组，单张 dataUrl <= 110000 字符、最多 9 张）；若认为值得沉淀为长期规则或含新业务口径，同时反问一次 WHY 并调用 sync_workbench_delta / propose_tuning_note，并在末尾附工作台同步回执；仅在穷尽备选路径仍遇 L3 真阻塞时调用 fail_task_work（传 blocker_tier: "true_blocker" 与 attempted_paths）。`;
  }
  if (kind === 'chat_turn') {
    return `${sourceBanner}【回复交回方式（必须遵守）】如有需要可先调用只读 MCP 工具（list_capabilities / list_tasks / get_task / search_knowledge / list_sops / list_skills / list_tuning_notes）核实上下文；若机主本轮提供了增量业务事实、改稿偏好或排期，务必随 post_workbench_reply 的 deltas 参数（或单独调用 sync_workbench_delta）同步入库，并在回复末尾附「工作台同步回执」；最后**必须调用 xiansuo-ai MCP 工具 post_workbench_reply**（传 job_id="${job.id}" 与 reply，以及可选 suggestions / task_proposal / sop_proposal / layout / task_plan / kb_categories / deltas）把回复和待确认提案推回工作台右侧对话框。所有提案仅作展示、绝不代点确认。`;
  }
  return `${sourceBanner}【完成交回方式（必须遵守）】当前已由工作台预先认领这一步（task_id=${taskId}, step_id=${stepId}）。执行中若遇单个工具报错、资料未预挂载或抓取失败，先调用 xiansuo-ai MCP 工具 list_capabilities（可传 failed_capability）发现可用只读原子能力与备选绕路链自行完成目标，切勿直接调用 fail_task_work；完成后请调用 xiansuo-ai MCP 工具 submit_step_output 提交步骤成果（items 至少 1 条非空正文；materialIds 仅填参考资料 id；若步骤要求配真实截图或视觉脑图，可将压缩后的图片经 items[].images 直接挂进卡片，单张 dataUrl <= 110000 字符、最多 9 张；questions 最多 ${MAX_STEP_QUESTIONS} 条；若本步绕过了受阻路径请一并传 bypassed_paths，若进行了交付前内部自检返工请传 self_check_rounds），若本步沉淀了新业务规则/偏好请一并调用 sync_workbench_delta / propose_tuning_note 并附工作台同步回执；仅在穷尽备选路径仍触及 L3 真阻塞时调用 fail_task_work，且必须传入 blocker_tier: "true_blocker" 与 attempted_paths 列表。绝不替机主点击确认、固化 SOP 或对外发布。`;
}

export function isForbiddenModel(model) {
  const clean = String(model || '').trim();
  return Boolean(clean && FORBIDDEN_MODEL_RE.test(clean));
}

export function assertNeonModelAllowed(model, defaultModel = '') {
  const clean = String(model || '').trim();
  const resolved = clean || String(defaultModel || '').trim();
  if (!resolved) return '';
  if (isForbiddenModel(resolved)) {
    throw new Error(
      `拒绝使用或降级到模型「${resolved}」：根据 Gemini 4 Neon 锁定策略，禁止切换到 hydrogen / flash / flash_lite。`,
    );
  }
  return resolved;
}

export function filterSafeAgyModels(models) {
  if (!Array.isArray(models)) return [];
  const filtered = [];
  for (const item of models) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || '').trim().slice(0, 120);
    if (!id || /\s/.test(id) || isForbiddenModel(id)) continue;
    const label = String(item.label || id).trim().slice(0, 160);
    if (isForbiddenModel(label)) continue;
    filtered.push({ id, label });
  }
  filtered.sort((a, b) => {
    const score = (m) => (m.id === DEFAULT_NEON_MODEL ? 0 : m.id.startsWith('gemini-4-neon') ? 1 : 2);
    return score(a) - score(b);
  });
  return filtered.slice(0, 60);
}

export function resolveL3Context(job, context) {
  if (context && typeof context === 'object') return context;
  if (typeof job?.prompt === 'string' && job.prompt.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(job.prompt);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 回退普通文本 prompt
    }
  }
  return null;
}

function formatPrefItem(pref) {
  if (!pref || typeof pref !== 'object') return String(pref ?? '');
  const parts = [];
  if (pref['信号']) parts.push(`[${pref['信号']}]`);
  if (pref['类别']) parts.push(`(${pref['类别']})`);
  if (pref['适用范围']) parts.push(`<${pref['适用范围']}>`);
  const rule = pref['偏好要求'] ?? pref.rule ?? '';
  const head = `${parts.join('')}${parts.length ? ' ' : ''}${rule}`.trim();
  const sample = pref['标杆样张'] ? `\n  标杆样张：${String(pref['标杆样张']).trim()}` : '';
  return head ? `- ${head}${sample}` : '';
}

function formatBoundedSkills(skillsList, { totalBudget = 24_000, maxSkills = 6 } = {}) {
  const valid = skillsList
    .filter((sk) => sk && typeof sk === 'object' && (sk.title || sk.name || sk.text || sk.content))
    .slice(0, maxSkills);
  if (!valid.length) return '';
  const perCap = valid.length === 1 ? Math.min(12_000, totalBudget) : Math.min(8_000, Math.floor(totalBudget / valid.length));
  let rem = totalBudget;
  const blocks = [];
  for (let i = 0; i < valid.length; i += 1) {
    const sk = valid[i];
    const title = String(sk.title || sk.name || `Skill ${i + 1}`).trim();
    const rawText = String(sk.text ?? sk.content ?? '');
    if (rem <= 0 && rawText.length > 0) break;
    const cap = Math.min(perCap, rem);
    const text = rawText.length > cap ? `${rawText.slice(0, Math.max(0, cap - 16))}\n…（Skill 已按预算截断）` : rawText;
    rem = Math.max(0, rem - text.length);
    blocks.push(
      valid.length === 1
        ? `【Skill 参考路径（遇阻可绕路）：${title}】\n${SKILL_REFERENCE_PATH_DECLARATION}\n${text}`
        : `【Skill 参考路径 ${i + 1}/${valid.length}（遇阻可绕路）：${title}】\n${text}`,
    );
  }
  if (valid.length > 1) {
    return `${SKILL_REFERENCE_PATH_DECLARATION}\n\n${blocks.join('\n\n')}`;
  }
  return blocks.join('\n\n');
}

function formatCapabilitiesContext(context, { mcpAsync = false, deliveryTarget = null } = {}) {
  const rawCaps = Array.isArray(context?.available_capabilities) ? context.available_capabilities : [];
  const capLines = rawCaps
    .filter((c) => c && typeof c === 'object' && c.safety !== 'risky')
    .slice(0, 12)
    .map((c) => {
      const id = String(c.id || '').trim();
      const title = String(c['名称'] ?? c.title ?? id).trim();
      const entry = String(c['入口'] ?? c.entry ?? '').trim();
      const purpose = String(c['用途'] ?? c.purpose ?? '').trim();
      const fallbacks = Array.isArray(c['受阻备选'])
        ? c['受阻备选']
        : Array.isArray(c.availableFallbackIds)
          ? c.availableFallbackIds
          : Array.isArray(c.fallbackIds)
            ? c.fallbackIds
            : [];
      const bypass = String(c['绕路提示'] ?? c.errorBypassHint ?? '').trim();
      const fbText = fallbacks.length ? `｜受阻备选：${fallbacks.join(', ')}` : '';
      const bypassText = bypass ? `｜绕路：${bypass}` : '';
      return `- ${id ? `[${id}] ` : ''}${title}${entry ? `（入口：${entry}）` : ''}：${purpose}${fbText}${bypassText}`;
    });

  const canUseMcp = Boolean(mcpAsync && deliveryTarget?.channel !== 'bridge_cli');
  if (!capLines.length && !canUseMcp) return '';

  const intro = canUseMcp
    ? '遇到单工具报错、资料未挂载或抓取超时时，先调用 xiansuo-ai MCP 工具 list_capabilities（可传 failed_capability）检索可用只读原子能力与备选绕路链，优先自主绕路而非直接报阻塞。'
    : '遇到单路信息不足或脚本受阻时，优先在当前上下文与只读能力间自行绕路完成目标，切勿把单点报错当成任务阻塞。';

  return capLines.length
    ? `【可用业务原子能力与受阻绕路清单】\n${intro}\n${capLines.join('\n')}`
    : `【可用业务原子能力发现】\n${intro}`;
}

function formatBudgetedList(items, totalBudget, perItemCap, formatter) {
  let rem = totalBudget;
  const out = [];
  for (let i = 0; i < items.length; i += 1) {
    if (rem <= 0) break;
    const raw = items[i];
    const built = formatter(raw, i, Math.min(perItemCap, rem));
    if (!built || !built.line) continue;
    rem = Math.max(0, rem - built.used);
    out.push(built.line);
  }
  return out.join('\n\n');
}

export function buildStepPrompt(job, context, taskFile, { mcpAsync = false, imagePaths = [], deliveryTarget = null } = {}) {
  if (job.kind === 'l3_json') {
    const l3 = resolveL3Context(job, context);
    if (!l3) return job.prompt || '请严格只输出一个合法 JSON 对象。';
    const hasEnvelope =
      l3.user &&
      typeof l3.user === 'object' &&
      !Array.isArray(l3.user) &&
      l3.user.__l3_envelope === true;
    const effectiveUser = hasEnvelope ? l3.user.payload : l3.user;
    const rawImages = Array.isArray(l3.images)
      ? l3.images
      : hasEnvelope && Array.isArray(l3.user.images)
        ? l3.user.images
        : [];
    const userPayload = truncateJsonLeaves(effectiveUser ?? {}, 28_000);
    const imageLines = [
      ...imagePaths,
      ...rawImages.map(
        (im, idx) => `${im?.name || `附图${idx + 1}`}（图片数据已写入完整上下文文件：${taskFile || 'taskFile'}）`,
      ),
    ];
    return [
      String(
        l3.system ||
          '你是线索 AI 工作台结构化分析助手。请严格只输出符合指定 JSON Schema 的单个 JSON 对象，不要输出任何额外解释或 Markdown 围栏。',
      ),
      `【输入数据 JSON】\n${userPayload}`,
      imageLines.length ? `【附带图片（共 ${imageLines.length} 张）】\n${imageLines.join('\n')}` : '',
      l3.schema ? `【必须严格匹配的 JSON Schema】\n${JSON.stringify(l3.schema)}` : '',
      '请直接输出一个合法的 JSON 对象，不要附带前后说明文字。',
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  if (job.kind === 'probe' || !context) return job.prompt || '请执行本机检查任务并给出结果摘要。';

  if (job.kind === 'task_understand') {
    const fixed = Array.isArray(context.already_assigned_steps) && context.already_assigned_steps.length > 0;
    const understandRules = buildUnderstandSystemPrompt({ fixed });
    const mats = Array.isArray(context.materials)
      ? formatBudgetedList(context.materials.slice(0, 60), 18_000, 480, (m, _i, cap) => {
          const preview = String(m.opening ?? m.content ?? '').slice(0, cap);
          const line = `- ${m.id} [${m.kind}${m.folder ? `/${m.folder}` : ''}] ${m.title}: ${preview}`;
          return { line, used: preview.length + String(m.title || '').length + 24 };
        })
      : '';
    const ownSops = Array.isArray(context.own_sops)
      ? context.own_sops
          .map((p) => {
            const stepSummary = Array.isArray(p.steps) && p.steps.length
              ? ` | 步骤：${p.steps.map((st, idx) => `${idx + 1}.${st.title}${st.ask ? `(需先补:${st.ask})` : ''}`).join(' → ')}`
              : '';
            return `- ${p.id}「${p.title}」(${p.status}): ${p.purpose || ''}${stepSummary}`;
          })
          .join('\n')
      : '';
    const refSops = Array.isArray(context.reference_sops)
      ? context.reference_sops
          .map((p) => {
            const stepSummary = Array.isArray(p.steps) && p.steps.length
              ? ` | 步骤：${p.steps.map((st, idx) => `${idx + 1}.${st.title}`).join(' → ')}`
              : '';
            return `- ${p.id}「${p.title}」: ${p.purpose || ''}${stepSummary}`;
          })
          .join('\n')
      : '';
    const ownSkills = Array.isArray(context.own_skills) && context.own_skills.length
      ? context.own_skills
          .map((sk) => `- ${sk.id}「${sk.name}」: ${String(sk.description || '').slice(0, 160)}`)
          .join('\n')
      : '';
    const existingProjects = Array.isArray(context.existing_projects) && context.existing_projects.length
      ? context.existing_projects.join('、')
      : '';
    const kbCategories = Array.isArray(context.knowledge_categories) && context.knowledge_categories.length
      ? context.knowledge_categories.join('、')
      : '';
    const assignedSteps = fixed
      ? context.already_assigned_steps.map((t, idx) => `${idx + 1}. ${t}`).join('\n')
      : '';
    const assignedAsks = Array.isArray(context.already_assigned_step_asks) && context.already_assigned_step_asks.length
      ? context.already_assigned_step_asks.map((a) => `- ${a.title}：${a.ask}`).join('\n')
      : '';
    const capabilitiesBlock = formatCapabilitiesContext(context, { mcpAsync, deliveryTarget });
    return [
      '你正在通过官方 Sidecar 接管线索 AI 工作台的「对齐理解」阶段。',
      `【对齐理解规范（与内置引擎完全一致，必须遵守）】\n${understandRules}`,
      `【目标优先与三级阻塞分流原则】\n${GOAL_LOOP_EXECUTION_PROTOCOL}\n${BLOCKER_TRIAGE_PROTOCOL}`,
      `【任务】${job.taskTitle}（task_id: ${context.task_id || job.taskId}, revision: ${context.revision}）`,
      `【机主原始需求】${context.request || job.prompt || ''}`,
      context.answer ? `【补充背景】${context.answer}` : '',
      assignedSteps ? `【已指定步骤】\n${assignedSteps}` : '',
      assignedAsks ? `【已指定步骤开始前需补充】\n${assignedAsks}` : '',
      existingProjects ? `【已有项目】${existingProjects}` : '',
      kbCategories ? `【知识库已有分类】${kbCategories}` : '',
      ownSops ? `【机主已有业务 SOP（优先选用）】\n${ownSops}` : '',
      refSops ? `【参考草稿 SOP】\n${refSops}` : '',
      ownSkills ? `【已有的 Skill】\n${ownSkills}` : '',
      capabilitiesBlock,
      mats ? `【工作台资料清单（已按相关性与真源权重排序）】\n${mats}` : '',
      imagePaths.length ? `【附带图片（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
      `【完整上下文文件】${taskFile}`,
      buildDeliveryInstructions({ kind: 'task_understand', mcpAsync, deliveryTarget, job, context }),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  if (job.kind === 'task_revise') {
    const capabilitiesBlock = formatCapabilitiesContext(context, { mcpAsync, deliveryTarget });
    return [
      '你正在通过官方 Sidecar 接管工作台「单卡改稿」任务。',
      `【安全与口径红线】${GUARD}`,
      `【目标优先、自检与三级阻塞分流】\n${GOAL_LOOP_EXECUTION_PROTOCOL}\n${BLOCKER_TRIAGE_PROTOCOL}`,
      `【任务】${job.taskTitle}（task_id: ${context.task_id || job.taskId}, revision: ${context.revision}, step_id: ${context.step_id || job.stepId}, item_id: ${context.item_id}）`,
      `【目标卡片标题】${context.item_title || ''}`,
      `【当前草稿正文】\n${String(context.current_body || '').slice(0, 6000)}`,
      job.prompt ? `【机主修改要求与引用资料】\n${job.prompt}` : '',
      capabilitiesBlock,
      imagePaths.length ? `【机主附带截图（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
      `【完整上下文文件】${taskFile}`,
      buildDeliveryInstructions({ kind: 'task_revise', mcpAsync, deliveryTarget, job, context }),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  if (job.kind === 'chat_turn') {
    const hist =
      Array.isArray(context.history) && context.history.length
        ? context.history.map((h) => `${h.role === 'user' ? '机主' : '助手'}：${h.content}`).join('\n')
        : '';
    const cited =
      Array.isArray(context.citedMaterials) && context.citedMaterials.length
        ? context.citedMaterials.map((m) => `【引用资料：${m.title}】\n${String(m.content || '').slice(0, 4000)}`).join('\n\n')
        : '';
    const sops =
      Array.isArray(context.playbooks) && context.playbooks.length
        ? context.playbooks.map((p) => `- ${p.id}「${p.title}」(${p.status}): ${p.purpose || ''}`).join('\n')
        : '';
    return [
      `你正在通过官方 Sidecar 接管线索 AI 工作台右侧对话（板块：${context.surface || job.stepTitle}，scope：${context.scope || job.chatScope}）。`,
      `【本轮待回写任务】job_id=${job.id}`,
      context.task ? `【当前任务】${context.task.title}（task_id=${context.task.id}, 状态=${context.task.status}, 目标=${context.task.goal || ''}）` : '',
      sops ? `【工作台现有 SOP】\n${sops}` : '',
      hist ? `【本会话最近对话】\n${hist}` : '',
      `【机主本次发言】\n${job.prompt}`,
      cited,
      imagePaths.length ? `【机主附带截图（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
      `【完整上下文文件】${taskFile}`,
      buildDeliveryInstructions({ kind: 'chat_turn', mcpAsync, deliveryTarget, job, context }),
    ]
      .filter(Boolean)
      .join('\n\n');
  }

  const s = context.step || {};
  const skillsList =
    Array.isArray(context.skills) && context.skills.length
      ? context.skills
      : context.skill
        ? [context.skill]
        : [];
  const skillsBlock = formatBoundedSkills(skillsList, { totalBudget: 24_000, maxSkills: 6 });

  const rawPrefs = Array.isArray(context.active_preferences)
    ? context.active_preferences
    : Array.isArray(context.activePrefs)
      ? context.activePrefs
      : [];
  const prefsText = rawPrefs.map(formatPrefItem).filter(Boolean).join('\n');

  const settledRulings = Array.isArray(context.rulings?.settled) ? context.rulings.settled.filter(Boolean) : [];
  const openRulings = Array.isArray(context.rulings?.open) ? context.rulings.open.filter(Boolean) : [];

  const mats = Array.isArray(context.materials)
    ? formatBudgetedList(context.materials, 40_000, 10_000, (m, i, cap) => {
        const raw = String(m.content || '');
        const content = raw.length > cap ? `${raw.slice(0, Math.max(0, cap - 16))}\n…（资料已按预算截断）` : raw;
        const idTag = m.id ? ` (id: ${m.id})` : '';
        return {
          line: `${i + 1}. [${m.kind || '资料'}] ${m.title}${idTag}\n${content}`,
          used: content.length,
        };
      })
    : '';

  const prev = Array.isArray(context.previous_outputs)
    ? formatBudgetedList(context.previous_outputs, 16_000, 6_000, (p, _i, cap) => {
        const raw = String(p.content || '');
        const content = raw.length > cap ? `${raw.slice(0, Math.max(0, cap - 18))}\n…（前序成果已按预算截断）` : raw;
        const editsNote = Array.isArray(p['老板改动过的地方']) && p['老板改动过的地方'].length
          ? `\n  （老板人工改动了 ${p['老板改动过的地方'].length} 处，详见完整上下文文件）`
          : p['说明']
            ? `\n  （${p['说明']}）`
            : '';
        return {
          line: `- ${p.title}${editsNote}\n${content}`,
          used: content.length,
        };
      })
    : '';

  const supsCurrent = Array.isArray(context.supplements?.current) && context.supplements.current.length
    ? context.supplements.current.join('\n')
    : '';
  const supsBg = Array.isArray(context.supplements?.background) && context.supplements.background.length
    ? context.supplements.background.join('\n')
    : '';
  const deliverables = Array.isArray(context.deliverables) && context.deliverables.length
    ? context.deliverables.join('；')
    : '';
  const stepsOverview = Array.isArray(context.steps_overview) && context.steps_overview.length
    ? context.steps_overview
        .map((st) => `${st.index}. ${st.title}${st.status === 'doing' ? '（现在做这一步）' : st.status === 'done' ? '（已完成）' : ''}`)
        .join('\n')
    : '';
  const pastAnswers = Array.isArray(context.past_answers) && context.past_answers.length
    ? context.past_answers.map((a) => `- 问：${a.question}\n  答：${a.answer}`).join('\n')
    : '';
  const prevAsked = Array.isArray(context.previously_asked_questions) && context.previously_asked_questions.length
    ? context.previously_asked_questions.map((q) => `- ${q}`).join('\n')
    : '';
  const heldQs = Array.isArray(context.held_questions_to_ask) && context.held_questions_to_ask.length
    ? context.held_questions_to_ask.map((q) => `- ${q}`).join('\n')
    : '';
  const missingKinds = Array.isArray(context.missing_material_kinds) && context.missing_material_kinds.length
    ? context.missing_material_kinds.join('、')
    : '';

  const stepGoal = typeof s.goal === 'string' ? s.goal.trim() : '';
  const stepAcceptance = Array.isArray(s.acceptance)
    ? s.acceptance.map((x) => String(x || '').trim()).filter(Boolean)
    : [];
  const executionStyleLabel =
    (s.executionStyle ?? s.execution_style) === 'strict_checklist'
      ? '严格清单模式，请逐项核对'
      : '参考路径（遇阻可绕路）';
  const capabilitiesBlock = formatCapabilitiesContext(context, { mcpAsync, deliveryTarget });

  const lines = [
    '你正在执行线索 AI 工作台派发的跨设备任务步骤。',
    `【步骤执行规范（与内置引擎完全一致，必须严格遵守）】\n${STEP_SYSTEM_PROMPT}\n${STEP_QUESTION_PRECHECK_NOTE}`,
    `【任务】${job.taskTitle}（task_id: ${context.task_id || job.taskId}, revision: ${context.revision}, step_id: ${s.id || job.stepId}）`,
    `【目标】${context.goal || context.request || ''}`,
    deliverables ? `【最后要交的成果】${deliverables}` : '',
    stepsOverview ? `【整件事的步骤】\n${stepsOverview}` : '',
    `【当前步骤】${s.title || job.stepTitle}${s.output ? `（成果类型：${s.output}）` : ''}`,
    stepGoal ? `【本步终态目标（Goal）】${stepGoal}` : '',
    stepAcceptance.length
      ? `【交付前自检验收标准（Rubric）】\n${stepAcceptance.map((a, idx) => `${idx + 1}. ${a}`).join('\n')}`
      : '',
    s.detail ? `【步骤要求 · ${executionStyleLabel}】${s.detail}` : '',
    job.prompt ? `【机主本次补充指令】${job.prompt}` : '',
    supsCurrent ? `【本步最新补充】\n${supsCurrent}` : '',
    supsBg ? `【全局与前序补充】\n${supsBg}` : '',
    prefsText ? `【老板已确认的表达与改稿偏好（置顶必守，绝不遗漏）】\n${prefsText}` : '',
    settledRulings.length ? `【老板已经对齐的口径（置顶必守）】\n${settledRulings.map((r) => `- ${r}`).join('\n')}` : '',
    openRulings.length ? `【资料之间还没对齐的冲突】\n${openRulings.map((r) => `- ${r}`).join('\n')}` : '',
    skillsBlock,
    capabilitiesBlock,
    prev ? `【前面已确认的步骤产出】\n${prev}` : '',
    prevAsked ? `【前面已经问过老板的问题（不要重问）】\n${prevAsked}` : '',
    heldQs ? `【已经记下、稍后一起问老板的问题】\n${heldQs}` : '',
    pastAnswers ? `【老板以前回答过的问题】\n${pastAnswers}` : '',
    mats ? `【参考资料】\n${mats}` : '',
    missingKinds ? `【缺少的资料类别】${missingKinds}` : '',
    imagePaths.length ? `【附带截图（可用 read_file 查看）】\n${imagePaths.join('\n')}` : '',
    `【完整任务上下文文件】${taskFile}`,
  ];
  lines.push(buildDeliveryInstructions({ kind: 'task_step', mcpAsync, deliveryTarget, job, context }));
  return lines.filter(Boolean).join('\n\n');
}

export function buildAgyAppArgs({ resumeConversationId, model, title, prompt }) {
  const cleanModel = assertNeonModelAllowed(model);
  const modelArgs = cleanModel ? [`--model=${cleanModel}`] : [];
  const cleanResume = String(resumeConversationId || '').trim();
  if (cleanResume) {
    // agentapi send-message --as-user 不允许同时传 --title
    return ['send-message', '--as-user', ...modelArgs, cleanResume, prompt];
  }
  return ['new-conversation', ...modelArgs, `--title=${title}`, prompt];
}

export function extractAgyConversationId(stdout, excludeIds = []) {
  const text = String(stdout || '').trim();
  if (!text) return '';
  const excluded = new Set(
    excludeIds
      .map((x) => String(x || '').trim().toLowerCase())
      .filter(Boolean),
  );
  const accept = (v) => {
    const s = String(v || '').trim();
    return UUID_EXACT_RE.test(s) && !excluded.has(s.toLowerCase()) ? s : '';
  };

  // 1. 优先解析 agentapi JSON 响应里的明确会话字段
  const jsonCandidates = [text];
  const braceStart = text.indexOf('{');
  const braceEnd = text.lastIndexOf('}');
  if (braceStart >= 0 && braceEnd > braceStart) {
    jsonCandidates.push(text.slice(braceStart, braceEnd + 1));
  }
  for (const raw of jsonCandidates) {
    try {
      const obj = JSON.parse(raw);
      const picks = [
        obj?.response?.conversationId,
        obj?.response?.conversation_id,
        obj?.response?.cascadeId,
        obj?.response?.cascade_id,
        obj?.response?.id,
        obj?.conversationId,
        obj?.conversation_id,
        obj?.cascadeId,
        obj?.cascade_id,
        obj?.id,
      ];
      for (const p of picks) {
        const ok = accept(p);
        if (ok) return ok;
      }
    } catch {
      // not JSON
    }
  }

  // 2. 次优匹配带 conversation / cascade 标签的 UUID
  const labeled = text.match(
    /(?:conversation|cascade)[_\s-]*id["']?\s*[:=]\s*["']?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i,
  );
  if (labeled?.[1]) {
    const ok = accept(labeled[1]);
    if (ok) return ok;
  }

  // 3. 兜底取最后一个未被排除的 UUID（跳过 prompt 回显里夹带的 task_id / job_id）
  const all = text.match(UUID_GLOBAL_RE) || [];
  for (let i = all.length - 1; i >= 0; i -= 1) {
    const ok = accept(all[i]);
    if (ok) return ok;
  }
  return '';
}

export function parseStructuredResult(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return { ok: false, error: '输出为空', raw: text };

  const candidates = [text];
  const fenced = /```(?:json)?\s*\r?\n([\s\S]*?)\r?\n```/i.exec(text);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(text.slice(firstBrace, lastBrace + 1));
  }

  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate);
      if (value && typeof value === 'object') {
        return { ok: true, value, raw: text };
      }
    } catch {
      // 继续尝试下一个候选片段
    }
  }
  return { ok: false, error: '未解析到合法 JSON 结构', raw: text };
}
