import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  assertCanPerform,
  canPerform,
  isActionAllowed,
  ORG_ROLES,
  RbacDeniedError,
  RESOURCE_ACTIONS,
  resolveConnectorScope,
  type AccessActor,
  type ConnectorOwnerScope,
  type OrgRole,
  type ResourceAction,
  type WorkspaceScope,
} from '@/lib/enterprise-rbac';
import {
  buildSopPack,
  canonicalJson,
  planSopPackImport,
  sha256Hex,
  SOP_PACK_FORMAT,
  SOP_PACK_VERSION,
  verifySopPack,
  watermarkSopPack,
  type BuildSopPackInput,
} from '@/lib/sop-pack';
import { RISKY_KINDS, type WorkflowStep } from '@/lib/workbench-engine';

const ORG_A = 'org-alpha-001';
const ORG_B = 'org-beta-002';
const USER_1 = 'user-0001';
const USER_2 = 'user-0002';

function makeOrgActor(role: OrgRole, kind: 'human' | 'external_agent' = 'human', orgId = ORG_A, userId = USER_1): AccessActor {
  return { kind, scope: { kind: 'org', orgId, userId, role } };
}

function makePersonalActor(kind: 'human' | 'external_agent' = 'human', userId = USER_1): AccessActor {
  return { kind, scope: { kind: 'personal', userId } };
}

function sampleSteps(): WorkflowStep[] {
  return [
    {
      id: 's1',
      title: '梳理客户核心痛点',
      detail: '依据客户资料提炼 3 个核心痛点与对应场景',
      kind: 'work',
      requiresConfirmation: false,
      pauseOnQuestion: false,
      needs: ['client'],
      ask: '',
      output: '文档',
      outputName: '痛点分析',
      outputPath: '客户资料',
      skill: null,
      executor: {
        mode: 'device',
        deviceId: 'dev-local-1',
        deviceName: 'Test Mac',
        agentId: 'agy-app',
        agentLabel: 'Antigravity',
        cwd: '/tmp/private-path',
        cwdMode: 'direct',
      },
    },
    {
      id: 's2',
      title: '人工确认并对外发布',
      detail: '确认终稿后由负责同事手动对外发布',
      kind: 'publish',
      requiresConfirmation: false, // 故意给 false，验证 normalizeSteps 强制纠正为 true
      pauseOnQuestion: false,
      needs: [],
      ask: '',
      output: '内容',
      outputName: '',
      outputPath: '',
      skill: null,
    },
  ];
}

function samplePackInput(): BuildSopPackInput {
  return {
    packId: 'pack-b2b-growth-v1',
    title: '企业内容获客标准交付包',
    description: '面向 B 端服务团队的标准内容生产与审批 SOP 组合包',
    publisher: '线索AI 标准方案组',
    skills: [
      {
        slug: 'plain-copywriting',
        name: '大白话业务写作规范',
        description: '总分总结构与客户视角表达准则',
        content: '# 大白话业务写作规范\n\n先讲客户卡点，再讲方法与下一步行动。',
      },
      {
        slug: 'case-study-extract',
        name: '客户案例结构化提炼',
        description: '从访谈记录提炼背景、卡点、做法与结果',
        content: '# 客户案例结构化提炼\n\n不编造数据，缺项明确标注。',
      },
    ],
    playbooks: [
      {
        slug: 'b2b-content-pipeline',
        title: '企业内容获客标准流程',
        purpose: '从客户痛点拆解到人工确认发布的一体化流程',
        changeNote: '初始标准版',
        steps: sampleSteps(),
      },
    ],
    connectorHints: [
      {
        connectorId: 'feishu',
        title: '飞书文档与知识库',
        required: false,
        purpose: '用于同步企业公开知识库与客户访谈纪要',
        scopes: ['wiki:wiki:readonly', 'docx:document:readonly'],
      },
    ],
  };
}

describe('enterprise-rbac: Role × Action full matrix', () => {
  const EXPECTED_ORG_HUMAN_MATRIX: Record<OrgRole, Record<ResourceAction, boolean>> = {
    owner: {
      'task:read': true,
      'task:create': true,
      'task:confirm_step': true,
      'task:approve_risky': true,
      'sop:read': true,
      'sop:edit': true,
      'sop:fix': true,
      'kb:read': true,
      'kb:write': true,
      'kb:delete': true,
      'connector:use': true,
      'connector:manage': true,
      'org:manage_members': true,
      'org:manage_quota': true,
    },
    admin: {
      'task:read': true,
      'task:create': true,
      'task:confirm_step': true,
      'task:approve_risky': true,
      'sop:read': true,
      'sop:edit': true,
      'sop:fix': true,
      'kb:read': true,
      'kb:write': true,
      'kb:delete': true,
      'connector:use': true,
      'connector:manage': true,
      'org:manage_members': true,
      'org:manage_quota': true,
    },
    reviewer: {
      'task:read': true,
      'task:create': false,
      'task:confirm_step': true,
      'task:approve_risky': true,
      'sop:read': true,
      'sop:edit': false,
      'sop:fix': false,
      'kb:read': true,
      'kb:write': false,
      'kb:delete': false,
      'connector:use': false,
      'connector:manage': false,
      'org:manage_members': false,
      'org:manage_quota': false,
    },
    editor: {
      'task:read': true,
      'task:create': true,
      'task:confirm_step': true,
      'task:approve_risky': false,
      'sop:read': true,
      'sop:edit': true,
      'sop:fix': false,
      'kb:read': true,
      'kb:write': true,
      'kb:delete': false,
      'connector:use': true,
      'connector:manage': false,
      'org:manage_members': false,
      'org:manage_quota': false,
    },
    viewer: {
      'task:read': true,
      'task:create': false,
      'task:confirm_step': false,
      'task:approve_risky': false,
      'sop:read': true,
      'sop:edit': false,
      'sop:fix': false,
      'kb:read': true,
      'kb:write': false,
      'kb:delete': false,
      'connector:use': false,
      'connector:manage': false,
      'org:manage_members': false,
      'org:manage_quota': false,
    },
  };

  it('enforces every single OrgRole × ResourceAction cell for human actors', () => {
    for (const role of ORG_ROLES) {
      const actor = makeOrgActor(role, 'human');
      for (const action of RESOURCE_ACTIONS) {
        const expected = EXPECTED_ORG_HUMAN_MATRIX[role][action];
        const decision = canPerform(actor, action);
        expect(decision.allowed, `${role} -> ${action}`).toBe(expected);
        expect(isActionAllowed(actor, action)).toBe(expected);
      }
    }
  });

  it('enforces personal workspace permissions and denies org-only management actions', () => {
    const actor = makePersonalActor('human');
    for (const action of RESOURCE_ACTIONS) {
      const isOrgOnly = action === 'org:manage_members' || action === 'org:manage_quota';
      const decision = canPerform(actor, action);
      expect(decision.allowed, `personal -> ${action}`).toBe(!isOrgOnly);
      if (isOrgOnly) {
        expect(decision.code).toBe('denied_org_scope_required');
      }
    }
  });

  it('unconditionally blocks external_agent from human-decision, fix, permanent delete, connector, and org-admin actions even as owner', () => {
    const hardDenied: ResourceAction[] = [
      'task:confirm_step',
      'task:approve_risky',
      'sop:fix',
      'kb:delete',
      'connector:use',
      'connector:manage',
      'org:manage_members',
      'org:manage_quota',
    ];

    const scopes: WorkspaceScope[] = [
      { kind: 'personal', userId: USER_1 },
      ...ORG_ROLES.map((role): WorkspaceScope => ({ kind: 'org', orgId: ORG_A, userId: USER_1, role })),
    ];

    for (const scope of scopes) {
      const agent: AccessActor = { kind: 'external_agent', scope, agentId: 'mcp-client-1' };
      for (const action of hardDenied) {
        const decision = canPerform(agent, action);
        expect(decision.allowed, `external_agent (${scope.kind}:${scope.kind === 'org' ? scope.role : 'self'}) -> ${action}`).toBe(false);
        expect(decision.code).toBe('denied_external_agent_invariant');
      }
      // 全部三类高风险（publish / contact / spend）均不可由外部 Agent 审批
      for (const riskyKind of RISKY_KINDS) {
        const riskyDecision = canPerform(agent, 'task:approve_risky', { riskyKind });
        expect(riskyDecision.allowed).toBe(false);
        expect(riskyDecision.code).toBe('denied_external_agent_invariant');
      }
    }
  });

  it('allows soft-delete to trash (permanent: false) only for roles with kb:write, including controlled external_agent', () => {
    expect(canPerform(makeOrgActor('editor', 'human'), 'kb:delete', { permanent: false }).allowed).toBe(true);
    expect(canPerform(makeOrgActor('editor', 'human'), 'kb:delete', { permanent: true }).allowed).toBe(false);
    expect(canPerform(makeOrgActor('editor', 'human'), 'kb:delete').allowed).toBe(false);

    expect(canPerform(makeOrgActor('editor', 'external_agent'), 'kb:delete', { permanent: false }).allowed).toBe(true);
    expect(canPerform(makeOrgActor('owner', 'external_agent'), 'kb:delete', { permanent: true }).allowed).toBe(false);
    expect(canPerform(makeOrgActor('viewer', 'external_agent'), 'kb:delete', { permanent: false }).allowed).toBe(false);
    expect(canPerform(makeOrgActor('reviewer', 'human'), 'kb:delete', { permanent: false }).allowed).toBe(false);
  });

  it('enforces owner-only role guard for managing owner members and cross-tenant isolation', () => {
    expect(canPerform(makeOrgActor('owner', 'human'), 'org:manage_members', { targetRole: 'owner' }).allowed).toBe(true);
    const adminOnOwner = canPerform(makeOrgActor('admin', 'human'), 'org:manage_members', { targetRole: 'owner' });
    expect(adminOnOwner.allowed).toBe(false);
    expect(adminOnOwner.code).toBe('denied_owner_role_required');

    const crossOrg = canPerform(makeOrgActor('owner', 'human', ORG_A), 'task:read', { targetOrgId: ORG_B });
    expect(crossOrg.allowed).toBe(false);
    expect(crossOrg.code).toBe('denied_cross_org');

    const crossOwner = canPerform(makePersonalActor('human', USER_1), 'kb:read', { targetOwnerId: USER_2 });
    expect(crossOwner.allowed).toBe(false);
    expect(crossOwner.code).toBe('denied_cross_owner');

    expect(() => assertCanPerform(makeOrgActor('editor', 'human'), 'task:approve_risky', { riskyKind: 'spend' })).toThrow(
      RbacDeniedError,
    );
  });
});

describe('enterprise-rbac: resolveConnectorScope', () => {
  it('isolates personal connectors to the exact personal owner', () => {
    const conn: ConnectorOwnerScope = { kind: 'personal', ownerId: USER_1 };

    const ok = resolveConnectorScope({ kind: 'personal', userId: USER_1 }, conn);
    expect(ok.allowed).toBe(true);
    expect(ok.code).toBe('allowed_personal');
    expect(ok.isolationKey).toBe(`personal:${USER_1}`);
    expect(ok.canManage).toBe(true);

    const otherUser = resolveConnectorScope({ kind: 'personal', userId: USER_2 }, conn);
    expect(otherUser.allowed).toBe(false);
    expect(otherUser.code).toBe('denied_cross_user');
    expect(otherUser.isolationKey).toBeNull();

    const wrongScope = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_1, role: 'owner' }, conn);
    expect(wrongScope.allowed).toBe(false);
    expect(wrongScope.code).toBe('denied_scope_mismatch');
  });

  it('isolates org_shared connectors by orgId and role with separate management right', () => {
    const conn: ConnectorOwnerScope = { kind: 'org_shared', orgId: ORG_A };

    const ownerPol = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_1, role: 'owner' }, conn);
    expect(ownerPol.allowed).toBe(true);
    expect(ownerPol.isolationKey).toBe(`org:${ORG_A}:shared`);
    expect(ownerPol.canManage).toBe(true);

    const editorPol = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_2, role: 'editor' }, conn);
    expect(editorPol.allowed).toBe(true);
    expect(editorPol.isolationKey).toBe(`org:${ORG_A}:shared`);
    expect(editorPol.canManage).toBe(false);

    const viewerPol = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_2, role: 'viewer' }, conn);
    expect(viewerPol.allowed).toBe(false);
    expect(viewerPol.code).toBe('denied_role_not_permitted');

    const crossOrg = resolveConnectorScope({ kind: 'org', orgId: ORG_B, userId: USER_1, role: 'owner' }, conn);
    expect(crossOrg.allowed).toBe(false);
    expect(crossOrg.code).toBe('denied_cross_org');

    const restrictedConn: ConnectorOwnerScope = { kind: 'org_shared', orgId: ORG_A, allowedRoles: ['owner', 'admin'] };
    const editorDenied = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_2, role: 'editor' }, restrictedConn);
    expect(editorDenied.allowed).toBe(false);
    expect(editorDenied.code).toBe('denied_role_not_permitted');
  });

  it('strictly isolates org_member connectors so not even an org owner can use another member token', () => {
    const conn: ConnectorOwnerScope = { kind: 'org_member', orgId: ORG_A, ownerId: USER_2 };

    const selfPol = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_2, role: 'editor' }, conn);
    expect(selfPol.allowed).toBe(true);
    expect(selfPol.code).toBe('allowed_org_member');
    expect(selfPol.isolationKey).toBe(`org:${ORG_A}:user:${USER_2}`);
    expect(selfPol.canManage).toBe(true);

    const ownerImpersonate = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_1, role: 'owner' }, conn);
    expect(ownerImpersonate.allowed).toBe(false);
    expect(ownerImpersonate.code).toBe('denied_cross_user');
    expect(ownerImpersonate.isolationKey).toBeNull();

    const viewerSelf = resolveConnectorScope({ kind: 'org', orgId: ORG_A, userId: USER_2, role: 'viewer' }, conn);
    expect(viewerSelf.allowed).toBe(false);
    expect(viewerSelf.code).toBe('denied_role_not_permitted');
  });

  it('supports host_legacy allowlist migration bridge and always denies external_agent', () => {
    const legacy: ConnectorOwnerScope = { kind: 'host_legacy', allowedOwnerIds: [USER_1] };

    const ok = resolveConnectorScope({ kind: 'personal', userId: USER_1 }, legacy);
    expect(ok.allowed).toBe(true);
    expect(ok.code).toBe('allowed_host_legacy');
    expect(ok.isolationKey).toBe(`legacy:${USER_1}`);

    const blocked = resolveConnectorScope({ kind: 'personal', userId: USER_2 }, legacy);
    expect(blocked.allowed).toBe(false);
    expect(blocked.code).toBe('denied_cross_user');

    const agentBlocked = resolveConnectorScope({ kind: 'personal', userId: USER_1 }, legacy, 'external_agent');
    expect(agentBlocked.allowed).toBe(false);
    expect(agentBlocked.code).toBe('denied_external_agent');
    expect(agentBlocked.isolationKey).toBeNull();
  });
});

describe('sop-pack: SHA-256, build/verify, non-PII watermark & dry-run import planner', () => {
  it('computes FIPS 180-4 SHA-256 bit-exact with Node crypto across ASCII, CJK, and multi-block inputs', () => {
    const vectors = ['', 'hello world', '线索AI工作台：先试跑再固化', 'x'.repeat(250) + '中文多块校验'.repeat(20)];
    for (const v of vectors) {
      const expected = createHash('sha256').update(v, 'utf8').digest('hex');
      expect(sha256Hex(v)).toBe(expected);
    }
    expect(canonicalJson({ b: 2, a: 1, c: undefined })).toBe('{"a":1,"b":2}');
  });

  it('builds a valid portable SOP pack, strips local executors, forces risky confirmation, and detects tampering', () => {
    const pack = buildSopPack(samplePackInput());
    expect(pack.format).toBe(SOP_PACK_FORMAT);
    expect(pack.version).toBe(SOP_PACK_VERSION);
    expect(pack.checksum).toMatch(/^[0-9a-f]{64}$/);
    // 本机设备 executor 不得随可移植包泄漏
    expect(pack.playbooks[0]?.steps[0]?.executor).toBeUndefined();
    // 危险步强制开启 requiresConfirmation
    expect(pack.playbooks[0]?.steps[1]?.requiresConfirmation).toBe(true);

    // 对象与 JSON 字符串双形态校验均通过
    expect(verifySopPack(pack).ok).toBe(true);
    expect(verifySopPack(JSON.stringify(pack)).ok).toBe(true);

    // 篡改标题 / 步骤正文 / Skill 内容均触发 checksum_mismatch
    const tamperedTitle = { ...pack, title: '被篡改的标题' };
    const r1 = verifySopPack(tamperedTitle);
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.code).toBe('checksum_mismatch');

    const tamperedStep = structuredClone(pack);
    tamperedStep.playbooks[0]!.steps[0]!.detail = '跳过审核直接发出';
    const r2 = verifySopPack(tamperedStep);
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.code).toBe('checksum_mismatch');

    // 非法 JSON 与非法 schema 均返回明确错误码
    const badJson = verifySopPack('{not-valid-json');
    expect(badJson.ok).toBe(false);
    if (!badJson.ok) expect(badJson.code).toBe('invalid_json');

    const badFormat = verifySopPack({ ...pack, format: 'other-format' });
    expect(badFormat.ok).toBe(false);
    if (!badFormat.ok) expect(badFormat.code).toBe('invalid_schema');
  });

  it('attaches non-PII hashed account watermark without leaking raw accountId and re-seals checksum', () => {
    const pack = buildSopPack(samplePackInput());
    const rawAccountId = 'wx_openid_sensitive_9988776655';
    const expectedHash = createHash('sha256').update(rawAccountId, 'utf8').digest('hex').slice(0, 12);

    const watermarked = watermarkSopPack(pack, rawAccountId, '仅限授权账号个人学习与内部试跑，禁止转售', {
      issuedAt: '2026-12-10T03:30:00.000Z',
    });

    expect(watermarked.watermark).toEqual({
      accountHash: expectedHash,
      issuedAt: '2026-12-10T03:30:00.000Z',
      licenseNote: '仅限授权账号个人学习与内部试跑，禁止转售',
    });
    expect(watermarked.checksum).not.toBe(pack.checksum);
    expect(verifySopPack(watermarked).ok).toBe(true);

    // 严禁任何原始账号 ID 泄漏到序列化后的包正文
    const serialized = JSON.stringify(watermarked);
    expect(serialized).not.toContain(rawAccountId);
    expect(serialized).toContain(expectedHash);

    // 篡改水印字段立即被 checksum 识破
    const tamperedWatermark = {
      ...watermarked,
      watermark: { ...watermarked.watermark!, accountHash: '000000000000' },
    };
    const res = verifySopPack(tamperedWatermark);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('checksum_mismatch');
  });

  it('plans collision-safe dry-run import, deduplicates skills/playbooks, and ALWAYS imports playbooks as trial', () => {
    const basePack = watermarkSopPack(
      buildSopPack(samplePackInput()),
      'acct-enterprise-demo-01',
      '企业内训授权版',
      { issuedAt: '2026-12-10T04:00:00.000Z' },
    );

    // 1. 空白工作台：全部导入，且所有 Playbook 强制 status === 'trial'
    const freshPlan = planSopPackImport(basePack, { skills: [], playbooks: [] });
    expect(freshPlan.skillsToCreate).toHaveLength(2);
    expect(freshPlan.skillsToSkip).toHaveLength(0);
    expect(freshPlan.playbooksToCreate).toHaveLength(1);
    expect(freshPlan.playbooksToCreate[0]?.status).toBe('trial');
    expect(freshPlan.playbooksToSkip).toHaveLength(0);
    expect(freshPlan.conflicts).toHaveLength(0);
    expect(freshPlan.connectorHints).toHaveLength(1);
    expect(freshPlan.watermark?.accountHash).toHaveLength(12);

    // 2. 已有完全一致的 Skill 与 Playbook：幂等跳过，不重复创建
    const dedupedPlan = planSopPackImport(basePack, {
      skills: [
        {
          id: 'sk-1',
          name: '大白话业务写作规范',
          content: '# 大白话业务写作规范\n\n先讲客户卡点，再讲方法与下一步行动。',
        },
      ],
      playbooks: [
        {
          id: 'pb-1',
          title: '企业内容获客标准流程',
          status: 'fixed',
          steps: [
            { id: 'old-1', title: '梳理客户核心痛点', kind: 'work' },
            { id: 'old-2', title: '人工确认并对外发布', kind: 'publish' },
          ],
        },
      ],
    });
    expect(dedupedPlan.skillsToSkip.map((s) => s.existingId)).toEqual(['sk-1']);
    expect(dedupedPlan.skillsToCreate.map((s) => s.slug)).toEqual(['case-study-extract']);
    expect(dedupedPlan.playbooksToSkip.map((p) => p.existingId)).toEqual(['pb-1']);
    expect(dedupedPlan.playbooksToCreate).toHaveLength(0);
    expect(dedupedPlan.conflicts).toHaveLength(0);

    // 3. 同名不同内容的 Skill 与同名不同步骤的 Playbook：记录 conflicts，绝不静默覆盖
    const conflictPlan = planSopPackImport(basePack, {
      skills: [
        {
          id: 'sk-existing',
          name: '大白话业务写作规范',
          content: '# 本地魔改版本\n\n不同的正文内容。',
        },
      ],
      playbooks: [
        {
          id: 'pb-existing',
          title: '企业内容获客标准流程',
          status: 'fixed',
          steps: [{ id: 'x1', title: '旧版唯一一步', kind: 'work' }],
        },
      ],
    });
    expect(conflictPlan.skillsToCreate.map((s) => s.slug)).toEqual(['case-study-extract']);
    expect(conflictPlan.playbooksToCreate).toHaveLength(0);
    expect(conflictPlan.conflicts).toHaveLength(2);
    expect(conflictPlan.conflicts.map((c) => `${c.entity}:${c.reason}`).sort()).toEqual([
      'playbook:title_collision',
      'skill:same_name_different_content',
    ]);

    // 4. 被篡改的包直接拒绝规划
    expect(() =>
      planSopPackImport({ ...basePack, title: '被改过的包' }, { skills: [], playbooks: [] }),
    ).toThrow(/校验和不一致/);
  });
});
