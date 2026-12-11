// B2B 企业级多租户权限控制（RBAC）与连接器隔离纯规则深模块（零数据库迁移，浏览器与服务端通用）。
//
// 硬不变量：
// 1. 外部 Agent（external_agent）无论持有何种角色（哪怕被标为 owner），永远禁止：
//    - 确认步骤（task:confirm_step）
//    - 批准发布 / 联系客户 / 花钱等高风险动作（task:approve_risky）
//    - 固化 SOP（sop:fix）
//    - 永久删除知识库（kb:delete，除非显式指定 permanent: false 软删入回收站且底层角色允许写）
//    - 直接执行或管理外部连接器（connector:use / connector:manage）
//    - 管理组织成员与配额（org:manage_members / org:manage_quota）
// 2. 高风险审批（publish / contact / spend）仅限人类 owner / admin / reviewer（或个人工作台本人）。
// 3. 跨组织 / 跨个人工作台请求一律拒绝；连接器隔离支持 personal / org_shared / org_member / host_legacy，
//    为 B2B 部署替代单机 CONNECTOR_OWNER_IDS 环境变量提供干净接缝。
import { z } from 'zod';
import { RISKY_KINDS } from './workbench-engine';

export const ORG_ROLES = ['owner', 'admin', 'editor', 'reviewer', 'viewer'] as const;
export type OrgRole = (typeof ORG_ROLES)[number];
export const orgRoleSchema = z.enum(ORG_ROLES);

export const ORG_ROLE_LABELS: Readonly<Record<OrgRole, string>> = {
  owner: '组织所有者',
  admin: '组织管理员',
  reviewer: '审核拍板人',
  editor: '业务协作者',
  viewer: '只读访客',
};

export const ACTOR_KINDS = ['human', 'external_agent'] as const;
export type ActorKind = (typeof ACTOR_KINDS)[number];
export const actorKindSchema = z.enum(ACTOR_KINDS);

export const RESOURCE_ACTIONS = [
  'task:read',
  'task:create',
  'task:confirm_step',
  'task:approve_risky',
  'sop:read',
  'sop:edit',
  'sop:fix',
  'kb:read',
  'kb:write',
  'kb:delete',
  'connector:use',
  'connector:manage',
  'org:manage_members',
  'org:manage_quota',
] as const;
export type ResourceAction = (typeof RESOURCE_ACTIONS)[number];
export const resourceActionSchema = z.enum(RESOURCE_ACTIONS);

export type RiskyStepKind = (typeof RISKY_KINDS)[number];

export const workspaceScopeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('personal'),
    userId: z.string().min(1).max(128),
  }),
  z.object({
    kind: z.literal('org'),
    orgId: z.string().min(1).max(128),
    userId: z.string().min(1).max(128),
    role: orgRoleSchema,
  }),
]);
export type WorkspaceScope = z.infer<typeof workspaceScopeSchema>;

export interface AccessActor {
  kind: ActorKind;
  scope: WorkspaceScope;
  /** 可选外部 Agent 客户端标识（用于审计） */
  agentId?: string | undefined;
}

export interface CanPerformOptions {
  /** 当 action === 'task:approve_risky' 时，标明高风险类别（publish / contact / spend） */
  riskyKind?: RiskyStepKind | undefined;
  /** 当 action === 'kb:delete' 时：true（默认）表示永久彻底删除，false 表示软删进回收站 */
  permanent?: boolean | undefined;
  /** 当 action === 'org:manage_members' 时，可选被管理目标角色（仅 owner 可操作 owner） */
  targetRole?: OrgRole | undefined;
  /** 可选目标资源所属组织 ID，用于防跨租户越权 */
  targetOrgId?: string | null | undefined;
  /** 可选目标资源所属用户 ID，在个人工作台下校验本人归属 */
  targetOwnerId?: string | null | undefined;
}

export type PermissionDecisionCode =
  | 'allowed'
  | 'denied_external_agent_invariant'
  | 'denied_cross_org'
  | 'denied_cross_owner'
  | 'denied_org_scope_required'
  | 'denied_owner_role_required'
  | 'denied_role';

export interface PermissionDecision {
  allowed: boolean;
  code: PermissionDecisionCode;
  reason: string;
}

export class RbacDeniedError extends Error {
  readonly code: PermissionDecisionCode;
  readonly action: ResourceAction;

  constructor(action: ResourceAction, decision: PermissionDecision) {
    super(decision.reason);
    this.name = 'RbacDeniedError';
    this.code = decision.code;
    this.action = action;
  }
}

// 外部 Agent 绝对禁止的高权动作（与工作台范围或角色无关，永不可配置关闭）。
export const EXTERNAL_AGENT_HARD_DENIED_ACTIONS: ReadonlySet<ResourceAction> = new Set<ResourceAction>([
  'task:confirm_step',
  'task:approve_risky',
  'sop:fix',
  'connector:use',
  'connector:manage',
  'org:manage_members',
  'org:manage_quota',
]);

// 人类在组织工作台内的标准角色权限矩阵（kb:delete 此处代表永久删除；软删单独按 kb:write 放行）。
const ORG_ROLE_PERMISSIONS: Readonly<Record<OrgRole, ReadonlySet<ResourceAction>>> = {
  owner: new Set<ResourceAction>(RESOURCE_ACTIONS),
  admin: new Set<ResourceAction>(RESOURCE_ACTIONS),
  reviewer: new Set<ResourceAction>([
    'task:read',
    'task:confirm_step',
    'task:approve_risky',
    'sop:read',
    'kb:read',
  ]),
  editor: new Set<ResourceAction>([
    'task:read',
    'task:create',
    'task:confirm_step',
    'sop:read',
    'sop:edit',
    'kb:read',
    'kb:write',
    'connector:use',
  ]),
  viewer: new Set<ResourceAction>(['task:read', 'sop:read', 'kb:read']),
};

const RISKY_KIND_LABELS: Readonly<Record<RiskyStepKind, string>> = {
  publish: '对外发布',
  contact: '联系客户',
  spend: '资金支出',
};

const ORG_ONLY_ACTIONS: ReadonlySet<ResourceAction> = new Set<ResourceAction>([
  'org:manage_members',
  'org:manage_quota',
]);

function deny(code: PermissionDecisionCode, reason: string): PermissionDecision {
  return { allowed: false, code, reason };
}

function allow(reason = '允许执行该操作'): PermissionDecision {
  return { allowed: true, code: 'allowed', reason };
}

/**
 * 判断指定执行主体（人类 / 外部 Agent + 个人或组织范围）是否可执行某项资源动作。
 */
export function canPerform(
  actor: AccessActor,
  action: ResourceAction,
  opts: CanPerformOptions = {},
): PermissionDecision {
  const permanentDelete = action === 'kb:delete' ? opts.permanent !== false : false;

  // 1. 跨租户 / 跨归属隔离校验优先
  if (opts.targetOrgId) {
    if (actor.scope.kind !== 'org' || actor.scope.orgId !== opts.targetOrgId) {
      return deny('denied_cross_org', '禁止跨组织访问或修改其他组织的业务资源');
    }
  }
  if (opts.targetOwnerId && actor.scope.kind === 'personal' && actor.scope.userId !== opts.targetOwnerId) {
    return deny('denied_cross_owner', '个人工作台仅允许访问本人的业务数据');
  }

  // 2. 外部 Agent 不可逾越红线（无视 scope / role，哪怕角色为 owner 也一律硬拒绝）
  if (actor.kind === 'external_agent') {
    if (EXTERNAL_AGENT_HARD_DENIED_ACTIONS.has(action)) {
      if (action === 'task:approve_risky') {
        const label = opts.riskyKind ? RISKY_KIND_LABELS[opts.riskyKind] : '发布/联系/花钱';
        return deny(
          'denied_external_agent_invariant',
          `外部 Agent 严禁代人批准高风险步骤（${label}），必须由具备审批权限的真人确认`,
        );
      }
      return deny(
        'denied_external_agent_invariant',
        `外部 Agent 严禁执行高权动作「${action}」，必须由具备权限的真人操作`,
      );
    }
    if (action === 'kb:delete' && permanentDelete) {
      return deny(
        'denied_external_agent_invariant',
        '外部 Agent 严禁永久彻底删除知识库文件（仅允许软删进入回收站）',
      );
    }
  }

  // 3. 个人工作台范围：本人即完全控制者，但不具备组织级管理动作
  if (actor.scope.kind === 'personal') {
    if (ORG_ONLY_ACTIONS.has(action)) {
      return deny('denied_org_scope_required', '个人工作台不包含组织成员与组织配额管理');
    }
    return allow();
  }

  // 4. 组织工作台范围：按角色校验
  const role = actor.scope.role;

  // 4a. 知识库软删除（进入回收站）按 kb:write 权限判定，允许 editor 与受控外部 Agent 软删
  if (action === 'kb:delete' && !permanentDelete) {
    if (ORG_ROLE_PERMISSIONS[role].has('kb:write')) {
      return allow();
    }
    return deny('denied_role', `当前角色「${ORG_ROLE_LABELS[role]}」无权移入知识库回收站`);
  }

  // 4b. 高风险审批明确要求人类 owner / admin / reviewer
  if (action === 'task:approve_risky') {
    const label = opts.riskyKind ? RISKY_KIND_LABELS[opts.riskyKind] : '发布/联系/花钱';
    if (role === 'owner' || role === 'admin' || role === 'reviewer') {
      return allow();
    }
    return deny(
      'denied_role',
      `当前角色「${ORG_ROLE_LABELS[role]}」无权批准高风险步骤（${label}），需由组织所有者、管理员或审核拍板人确认`,
    );
  }

  // 4c. 组织成员管理中，只有 owner 可以变更或移除另一个 owner 角色
  if (action === 'org:manage_members' && opts.targetRole === 'owner' && role !== 'owner') {
    return deny('denied_owner_role_required', '仅组织所有者（owner）可指派或调整组织所有者角色');
  }

  if (ORG_ROLE_PERMISSIONS[role].has(action)) {
    return allow();
  }

  return deny('denied_role', `当前角色「${ORG_ROLE_LABELS[role]}」无权执行「${action}」`);
}

export function isActionAllowed(
  actor: AccessActor,
  action: ResourceAction,
  opts?: CanPerformOptions,
): boolean {
  return canPerform(actor, action, opts).allowed;
}

export function assertCanPerform(
  actor: AccessActor,
  action: ResourceAction,
  opts?: CanPerformOptions,
): void {
  const decision = canPerform(actor, action, opts);
  if (!decision.allowed) {
    throw new RbacDeniedError(action, decision);
  }
}

// ── B2B 连接器隔离策略（替代单机 CONNECTOR_OWNER_IDS 环境变量）──

export const connectorOwnerScopeSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('personal'),
    ownerId: z.string().min(1).max(128),
  }),
  z.object({
    kind: z.literal('org_shared'),
    orgId: z.string().min(1).max(128),
    allowedRoles: z.array(orgRoleSchema).min(1).optional(),
  }),
  z.object({
    kind: z.literal('org_member'),
    orgId: z.string().min(1).max(128),
    ownerId: z.string().min(1).max(128),
  }),
  z.object({
    kind: z.literal('host_legacy'),
    allowedOwnerIds: z.array(z.string().min(1).max(128)),
  }),
]);
export type ConnectorOwnerScope = z.infer<typeof connectorOwnerScopeSchema>;

export type ConnectorAccessCode =
  | 'allowed_personal'
  | 'allowed_org_shared'
  | 'allowed_org_member'
  | 'allowed_host_legacy'
  | 'denied_external_agent'
  | 'denied_cross_org'
  | 'denied_cross_user'
  | 'denied_role_not_permitted'
  | 'denied_scope_mismatch';

export interface ConnectorAccessPolicy {
  allowed: boolean;
  code: ConnectorAccessCode;
  reason: string;
  /** 连接器凭据与 CLI 状态的规范隔离命名空间；拒绝时为 null */
  isolationKey: string | null;
  /** 调用方是否同时拥有管理（绑定 / 重新授权 / 解绑）该连接器的权限 */
  canManage: boolean;
}

const DEFAULT_ORG_SHARED_CONNECTOR_ROLES: readonly OrgRole[] = ['owner', 'admin', 'editor'];

/**
 * 解析工作台作用域对目标连接器作用域的访问与凭据隔离策略。
 * - `personal`：仅限本人个人工作台，凭据按 `personal:<userId>` 隔离。
 * - `org_shared`：组织共享连接器，仅同组织内具备使用权限且在允许角色集合中的人类成员可用，按 `org:<orgId>:shared` 隔离；仅 owner/admin 可管理。
 * - `org_member`：组织内个人绑定连接器（如员工个人飞书/腾讯会议授权），严格隔离至同组织本人，任何管理员不得代用他人凭据，按 `org:<orgId>:user:<userId>` 隔离。
 * - `host_legacy`：向后兼容单机 `CONNECTOR_OWNER_IDS` 白名单迁移过渡。
 */
export function resolveConnectorScope(
  scope: WorkspaceScope,
  connectorScope: ConnectorOwnerScope,
  actorKind: ActorKind = 'human',
): ConnectorAccessPolicy {
  if (actorKind === 'external_agent') {
    return {
      allowed: false,
      code: 'denied_external_agent',
      reason: '外部 Agent 严禁直接调用或管理外部连接器',
      isolationKey: null,
      canManage: false,
    };
  }

  switch (connectorScope.kind) {
    case 'personal': {
      if (scope.kind !== 'personal') {
        return {
          allowed: false,
          code: 'denied_scope_mismatch',
          reason: '个人连接器不能在组织工作台作用域中直接复用',
          isolationKey: null,
          canManage: false,
        };
      }
      if (scope.userId !== connectorScope.ownerId) {
        return {
          allowed: false,
          code: 'denied_cross_user',
          reason: '无权访问其他用户的个人连接器凭据',
          isolationKey: null,
          canManage: false,
        };
      }
      return {
        allowed: true,
        code: 'allowed_personal',
        reason: '本人个人连接器访问已放行',
        isolationKey: `personal:${connectorScope.ownerId}`,
        canManage: true,
      };
    }

    case 'org_shared': {
      if (scope.kind !== 'org') {
        return {
          allowed: false,
          code: 'denied_scope_mismatch',
          reason: '组织共享连接器仅可在对应组织工作台内使用',
          isolationKey: null,
          canManage: false,
        };
      }
      if (scope.orgId !== connectorScope.orgId) {
        return {
          allowed: false,
          code: 'denied_cross_org',
          reason: '禁止跨组织访问其他企业的共享连接器',
          isolationKey: null,
          canManage: false,
        };
      }
      const allowedRoles = connectorScope.allowedRoles ?? DEFAULT_ORG_SHARED_CONNECTOR_ROLES;
      const baseAllowed = canPerform({ kind: 'human', scope }, 'connector:use').allowed;
      if (!baseAllowed || !allowedRoles.includes(scope.role)) {
        return {
          allowed: false,
          code: 'denied_role_not_permitted',
          reason: `当前角色「${ORG_ROLE_LABELS[scope.role]}」无权调用该组织共享连接器`,
          isolationKey: null,
          canManage: false,
        };
      }
      return {
        allowed: true,
        code: 'allowed_org_shared',
        reason: '组织共享连接器访问已放行',
        isolationKey: `org:${connectorScope.orgId}:shared`,
        canManage: canPerform({ kind: 'human', scope }, 'connector:manage').allowed,
      };
    }

    case 'org_member': {
      if (scope.kind !== 'org') {
        return {
          allowed: false,
          code: 'denied_scope_mismatch',
          reason: '组织成员专属连接器仅可在所属组织工作台内使用',
          isolationKey: null,
          canManage: false,
        };
      }
      if (scope.orgId !== connectorScope.orgId) {
        return {
          allowed: false,
          code: 'denied_cross_org',
          reason: '禁止跨组织访问其他企业的成员连接器',
          isolationKey: null,
          canManage: false,
        };
      }
      if (scope.userId !== connectorScope.ownerId) {
        return {
          allowed: false,
          code: 'denied_cross_user',
          reason: '组织成员个人连接器严格按人隔离，禁止其他成员或管理员代用',
          isolationKey: null,
          canManage: false,
        };
      }
      if (!canPerform({ kind: 'human', scope }, 'connector:use').allowed) {
        return {
          allowed: false,
          code: 'denied_role_not_permitted',
          reason: `当前角色「${ORG_ROLE_LABELS[scope.role]}」无权执行连接器同步`,
          isolationKey: null,
          canManage: false,
        };
      }
      return {
        allowed: true,
        code: 'allowed_org_member',
        reason: '组织成员本人专属连接器访问已放行',
        isolationKey: `org:${connectorScope.orgId}:user:${connectorScope.ownerId}`,
        canManage: true,
      };
    }

    case 'host_legacy': {
      if (!canPerform({ kind: 'human', scope }, 'connector:use').allowed) {
        return {
          allowed: false,
          code: 'denied_role_not_permitted',
          reason: '当前角色无权使用单机遗留白名单连接器',
          isolationKey: null,
          canManage: false,
        };
      }
      const normalized = new Set(connectorScope.allowedOwnerIds.map((id) => id.trim()).filter(Boolean));
      if (!normalized.has(scope.userId)) {
        return {
          allowed: false,
          code: 'denied_cross_user',
          reason: '当前账号不在单机连接器白名单内',
          isolationKey: null,
          canManage: false,
        };
      }
      return {
        allowed: true,
        code: 'allowed_host_legacy',
        reason: '已命中兼容模式单机连接器白名单',
        isolationKey: `legacy:${scope.userId}`,
        canManage: scope.kind === 'personal' || scope.role === 'owner' || scope.role === 'admin',
      };
    }
  }
}
