// 业务原子能力目录（Atomic Capability Registry）：纯规则深度模块（零 I/O）
// 把底层零散工具收口为 5 大业务域的正交、窄接口原子能力清单，声明用途、只读/副作用安全级别、可用条件与失败备选绕路链。
// 供内置 AI（workbench-ai.server.ts）、跨设备 Bridge（scripts/bridge/prompts.mjs）与外部 Agent（list_capabilities MCP）共用。

export const CAPABILITY_DOMAINS = ['kb', 'media', 'connector', 'quality', 'workbench'] as const;
export type CapabilityDomain = (typeof CAPABILITY_DOMAINS)[number];
export const CAPABILITY_SAFETIES = ['read', 'draft', 'risky'] as const;
export type CapabilitySafety = (typeof CAPABILITY_SAFETIES)[number];
export type CapabilityTransport = 'mcp' | 'connector' | 'bridge_local' | 'builtin';

export interface AtomicCapability {
  id: string;
  title: string;
  domain: CapabilityDomain;
  purpose: string;
  safety: CapabilitySafety;
  transport: CapabilityTransport;
  /** 建议调用的入口名（MCP 工具名 / 连接器动作 / 内置模块名） */
  entry: string;
  /** 本能力报错、超时或返回为空时，优先尝试的备选原子能力 ID（按优先级排列） */
  fallbackIds: readonly string[];
  /** 遇到失败时的绕路提示（直接指导模型自主切换，而非立刻报阻塞） */
  errorBypassHint: string;
  /** 何时可用：always=内置与远程恒可用；mcp_only=需外部 MCP；local_bridge=需在线本机/远程设备；connector=需对应连接器已接通 */
  availability: 'always' | 'mcp_only' | 'local_bridge' | 'connector';
  connectorId?: 'feishu' | 'tmeet' | 'dedao' | 'whisper' | undefined;
}

export const ATOMIC_CAPABILITY_REGISTRY: readonly AtomicCapability[] = [
  // 1. 全库智能检索与上下文域（kb）
  {
    id: 'kb.search_full',
    title: '全库正文关键词与语义检索',
    domain: 'kb',
    purpose: '跨全部知识库目录检索真实业务资料、客户原话、历史成稿与定价口径，不必等机主提前手动挂载',
    safety: 'read',
    transport: 'mcp',
    entry: 'search_knowledge',
    fallbackIds: ['kb.list_and_read', 'workbench.read_results'],
    errorBypassHint: '关键词无命中时先拆短核心词或换同义业务词重试，再列目录浏览标题定位',
    availability: 'mcp_only',
  },
  {
    id: 'kb.list_and_read',
    title: '按目录浏览并精读知识库全文',
    domain: 'kb',
    purpose: '按分类浏览资料清单并读取指定资料完整正文，补齐摘要截断的细节',
    safety: 'read',
    transport: 'mcp',
    entry: 'list_knowledge / read_knowledge_file',
    fallbackIds: ['workbench.read_results'],
    errorBypassHint: '单篇资料找不到时先查最近已确认成果（list_results）或对话补充记录',
    availability: 'mcp_only',
  },
  {
    id: 'kb.read_preferences_and_conflicts',
    title: '读取已确认偏好与口径冲突裁决',
    domain: 'kb',
    purpose: '获取机主已确认的表达习惯、正面样张以及已裁决/待裁决的知识口径冲突，防跑偏与幻觉',
    safety: 'read',
    transport: 'mcp',
    entry: 'list_tuning_notes / list_knowledge_conflicts / list_owner_remarks',
    fallbackIds: ['kb.search_full'],
    errorBypassHint: '调优列表为空时退回检索知识库历史样张与前序已确认成果',
    availability: 'mcp_only',
  },

  // 2. 实机截图与视觉脑图域（media）
  {
    id: 'media.capture_device_screen',
    title: '跨设备软件真实界面截图',
    domain: 'media',
    purpose: '在已接通的本机或测试机截取真实业务软件界面截图，压缩后直接附到成果卡片配图',
    safety: 'read',
    transport: 'bridge_local',
    entry: 'local_screenshot / browser_capture',
    fallbackIds: ['media.generate_mindmap', 'media.reuse_replay_snapshot'],
    errorBypassHint: '目标软件未打开或截屏不可用时，自动改用视觉脑图生成或历史快照 /replay 还原截图',
    availability: 'local_bridge',
  },
  {
    id: 'media.generate_mindmap',
    title: '生成清晰业务脑图 / 配图',
    domain: 'media',
    purpose: '把复杂逻辑或对比表转为结构清晰、手机易读的视觉脑图或信息图并挂载到成果卡',
    safety: 'draft',
    transport: 'bridge_local',
    entry: 'image_generator / 本地绘图工具',
    fallbackIds: ['media.reuse_replay_snapshot', 'kb.search_full'],
    errorBypassHint: '生图工具暂不可用时改用历史快照或明确给出一句配图建议，绝不因此阻塞文案交稿',
    availability: 'local_bridge',
  },
  {
    id: 'media.reuse_replay_snapshot',
    title: '基于历史溯源快照还原界面图',
    domain: 'media',
    purpose: '利用工作台零迁移历史快照 `/replay` 按短码构建脱敏后的真实业务页面截图素材',
    safety: 'read',
    transport: 'builtin',
    entry: '/replay/$code',
    fallbackIds: ['kb.list_and_read'],
    errorBypassHint: '无对应短码快照时跳过配图强依赖并在正文末尾留 1 句配图提示',
    availability: 'always',
  },

  // 3. 跨渠道只读采集域（connector）
  {
    id: 'connector.feishu_read',
    title: '飞书文档 / 多维表格 / 妙记只读拉取',
    domain: 'connector',
    purpose: '只读检索并拉取飞书云文档、多维表格与会议妙记原文作为一手事实依据',
    safety: 'read',
    transport: 'connector',
    entry: 'feishu:search / doc / base-records / minutes-detail',
    fallbackIds: ['kb.search_full', 'connector.tmeet_read'],
    errorBypassHint: '飞书单条接口超时或未授权时，先回退检索工作台知识库已同步副本，勿立刻报任务失败',
    availability: 'connector',
    connectorId: 'feishu',
  },
  {
    id: 'connector.tmeet_read',
    title: '腾讯会议录制与元宝纪要只读拉取',
    domain: 'connector',
    purpose: '只读检索已结束会议纪要与逐字稿，提取真实客户原话与承诺事项',
    safety: 'read',
    transport: 'connector',
    entry: 'tmeet:record-search / record-minutes / record-transcript',
    fallbackIds: ['kb.search_full'],
    errorBypassHint: '录制检索为空或超时时改查知识库历史会议资料或飞书妙记',
    availability: 'connector',
    connectorId: 'tmeet',
  },
  {
    id: 'connector.dedao_read',
    title: '得到大脑 / 笔记只读拉取',
    domain: 'connector',
    purpose: '只读拉取得到语音笔记与归档内容补充一线素材',
    safety: 'read',
    transport: 'connector',
    entry: 'dedao:sprout_archive',
    fallbackIds: ['kb.search_full'],
    errorBypassHint: '得到拉取失败时改查知识库已沉淀素材继续推进',
    availability: 'connector',
    connectorId: 'dedao',
  },
  {
    id: 'connector.local_readonly_cli',
    title: '本机已授权只读业务脚本 / 渠道查询',
    domain: 'connector',
    purpose: '在本机在线环境下只读核验外部业务渠道或本地文件夹最新数据（绝不执行未确认的外发或改价）',
    safety: 'read',
    transport: 'bridge_local',
    entry: 'local_readonly_cli / whisper',
    fallbackIds: ['kb.search_full', 'workbench.read_results'],
    errorBypassHint: '单条本地命令失败时检查替代只读数据源或已入库历史快照，不把单命令非零退出码当终态阻塞',
    availability: 'local_bridge',
  },

  // 4. 质量验收与自检域（quality）
  {
    id: 'quality.rubric_and_conflict_check',
    title: '交付前口径、红线与验收自检',
    domain: 'quality',
    purpose: '在交稿前自动核对步骤验收标准、单卡【待补充】上限（<=3）、禁词/套话壳与知识冲突，不达标先内部自修',
    safety: 'read',
    transport: 'builtin',
    entry: 'auditStepOutputQuality / auditAcceptanceRubric',
    fallbackIds: ['kb.read_preferences_and_conflicts'],
    errorBypassHint: '发现未覆盖验收项时先在当前回合内返工补齐再提交，不直接交半成品',
    availability: 'always',
  },
  {
    id: 'quality.workbench_health_audit',
    title: '工作台四板块健康与结构巡检',
    domain: 'quality',
    purpose: '只读扫描 SOP 伪步骤、僵化 Skill、重复旧任务、命名与排期异常，生成可确认的治理方案',
    safety: 'read',
    transport: 'mcp',
    entry: 'run_workbench_audit',
    fallbackIds: ['kb.list_and_read'],
    errorBypassHint: '远端审计接口不可达时改由读取本地任务与 SOP 列表完成等价诊断',
    availability: 'mcp_only',
  },

  // 5. 工作台安全草稿与沉淀域（workbench）
  {
    id: 'workbench.read_results',
    title: '回读历史任务与已确认成果',
    domain: 'workbench',
    purpose: '读取当前任务及关联任务中已确认的成果、前序问答与步骤上下文，避免重复提问或翻旧账',
    safety: 'read',
    transport: 'mcp',
    entry: 'get_task / list_results / read_result / get_task_chat',
    fallbackIds: [],
    errorBypassHint: '指定成果不存在时用 list_results 按关键字回查或从知识库归档读取',
    availability: 'mcp_only',
  },
  {
    id: 'workbench.draft_and_delta_sync',
    title: '提交待确认成果与增量沉淀',
    domain: 'workbench',
    purpose: '提交步骤成果、改卡草稿或一次性同步新资料/待确认调优意见（绝不代点确认、固化或对外发布）',
    safety: 'draft',
    transport: 'mcp',
    entry: 'submit_step_output / update_draft_item / sync_workbench_delta',
    fallbackIds: ['workbench.read_results'],
    errorBypassHint: '遇到版本号冲突先 get_task 拉最新 revision 再提交，绝不覆盖机主手改内容',
    availability: 'mcp_only',
  },
];

export interface CapabilityEnvInput {
  /** 是否运行在支持外部 MCP 工具的 Agent 环境（Antigravity / Codex / Claude Code 等） */
  hasMcp?: boolean | undefined;
  /** 是否有在线本机/跨设备 Bridge 可执行本地截图/生图/只读脚本 */
  hasLocalBridge?: boolean | undefined;
  /** 已接通并授权的只读连接器列表 */
  connectedConnectors?: readonly string[] | undefined;
  /** 按领域过滤 */
  domain?: CapabilityDomain | undefined;
  /** 按安全级别过滤（默认排除 risky，仅返回 read/draft） */
  safety?: CapabilitySafety | undefined;
}

export interface ResolvedCapability extends AtomicCapability {
  available: boolean;
  unavailableReason?: string | undefined;
  availableFallbackIds: string[];
}

export function resolveAvailableCapabilities(env: CapabilityEnvInput = {}): ResolvedCapability[] {
  const hasMcp = env.hasMcp === true;
  const hasLocalBridge = env.hasLocalBridge === true;
  const connected = new Set((env.connectedConnectors ?? []).map((x) => x.trim().toLowerCase()).filter(Boolean));

  const availabilityMap = new Map<string, { available: boolean; reason?: string | undefined }>();
  for (const cap of ATOMIC_CAPABILITY_REGISTRY) {
    let available = true;
    let reason: string | undefined;
    if ((cap.availability === 'mcp_only' || cap.transport === 'mcp') && !hasMcp) {
      available = false;
      reason = '当前为内置模型直出，不支持直接调用 MCP 工具';
    } else if (cap.availability === 'local_bridge' && !hasLocalBridge) {
      available = false;
      reason = '当前无在线本机/跨设备 Bridge 节点';
    } else if (cap.availability === 'connector') {
      if (!cap.connectorId || !connected.has(cap.connectorId)) {
        available = false;
        reason = `连接器 ${cap.connectorId ?? 'unknown'} 未接通或未在本机授权`;
      }
    }
    availabilityMap.set(cap.id, { available, reason });
  }

  return ATOMIC_CAPABILITY_REGISTRY.filter((cap) => {
    if (env.domain && cap.domain !== env.domain) return false;
    if (env.safety && cap.safety !== env.safety) return false;
    return true;
  }).map((cap) => {
    const status = availabilityMap.get(cap.id) ?? { available: false };
    const availableFallbackIds = cap.fallbackIds.filter((fid) => availabilityMap.get(fid)?.available === true);
    return {
      ...cap,
      available: status.available,
      ...(status.reason ? { unavailableReason: status.reason } : {}),
      availableFallbackIds,
    };
  });
}

export function suggestFallbackCapabilities(
  failedIdOrHint: string,
  resolved: readonly ResolvedCapability[],
): ResolvedCapability[] {
  const needle = (failedIdOrHint ?? '').trim().toLowerCase();
  const byId = new Map(resolved.map((c) => [c.id, c]));
  const direct = byId.get(needle);
  if (direct) {
    return direct.availableFallbackIds
      .map((id) => byId.get(id))
      .filter((c): c is ResolvedCapability => Boolean(c && c.available));
  }

  // 按关键字匹配受阻能力（例如 "feishu" / "screenshot" / "whisper"）后返回其可用备选链
  const matched = resolved.filter(
    (c) =>
      c.id.toLowerCase().includes(needle) ||
      c.entry.toLowerCase().includes(needle) ||
      c.title.toLowerCase().includes(needle),
  );
  const out: ResolvedCapability[] = [];
  const seen = new Set<string>();
  for (const cap of matched) {
    for (const fid of cap.availableFallbackIds) {
      if (seen.has(fid)) continue;
      const fb = byId.get(fid);
      if (fb && fb.available) {
        seen.add(fid);
        out.push(fb);
      }
    }
  }
  if (out.length > 0) return out;

  // 兜底推荐通用全库只读检索能力；无 MCP 挂载（如内置模型直出）时仅回退内置可用能力
  const mcpDefaults = resolved.filter(
    (c) => c.available && (c.id === 'kb.search_full' || c.id === 'workbench.read_results'),
  );
  if (mcpDefaults.length > 0) return mcpDefaults;
  return resolved.filter((c) => c.available && c.transport === 'builtin');
}

export function formatCapabilitiesForPrompt(
  resolved: readonly ResolvedCapability[],
  opts?: { onlyAvailable?: boolean | undefined; maxItems?: number | undefined },
): { id: string; 名称: string; 安全级别: string; 用途: string; 入口: string; 受阻备选: string[]; 绕路提示: string }[] {
  const onlyAvailable = opts?.onlyAvailable !== false;
  const maxItems = typeof opts?.maxItems === 'number' && opts.maxItems > 0 ? opts.maxItems : 12;
  const list = resolved.filter((c) => (!onlyAvailable || c.available) && c.safety !== 'risky').slice(0, maxItems);
  return list.map((c) => ({
    id: c.id,
    名称: c.title,
    安全级别: c.safety === 'read' ? '只读可自主调用' : '草稿/待确认（绝不代人确认）',
    用途: c.purpose,
    入口: c.entry,
    受阻备选: c.availableFallbackIds,
    绕路提示: c.errorBypassHint,
  }));
}
