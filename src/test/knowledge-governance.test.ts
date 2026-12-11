import { describe, expect, it } from 'vitest';
import {
  areNearDuplicateSiblingLeaves,
  classifyDocRole,
  detectFolderAnomalies,
  detectVersionChains,
  normalizeTopicKey,
  shouldSkipRoleConflict,
} from '@/lib/knowledge-governance';

describe('知识库治理纯规则（版本链 / 角色分层 / 伪冲突屏蔽 / 目录异常）', () => {
  it('normalizeTopicKey 归并同名与异名演进版本号、日期与草稿/定稿后缀', () => {
    const k1 = normalizeTopicKey('AI业务工作台_五天总课表_v1.md');
    const k2 = normalizeTopicKey('AI业务工作台五天总课表（最终定稿）.md');
    const k3 = normalizeTopicKey('AI业务工作台-五天总课表(2026-12-05).docx');
    expect(k1).toBe('ai业务工作台五天总课表');
    expect(k2).toBe(k1);
    expect(k3).toBe(k1);
  });

  it('classifyDocRole 区分 L0 真源、历史会议纪要、日更草稿、测试示例、短摘要与常规资料', () => {
    expect(classifyDocRole({ title: 'AI业务工作台五天总课表（官方真源）', category: '产品与课程' })).toBe('l0_truth');
    expect(classifyDocRole({ title: '销转沟通复盘', category: '沟通记录', source: 'tmeet:record:123' })).toBe('historical_minutes');
    expect(classifyDocRole({ title: '日常同步记录', category: '常规资料', source: 'feishu:minute:min_abc123' })).toBe('historical_minutes');
    expect(classifyDocRole({ title: '12月9日选题', category: '每日素材', source: '' })).toBe('daily_draft');
    expect(classifyDocRole({ title: '山野茶事客户档案', category: '演示示例' })).toBe('test_sample');
    expect(classifyDocRole({ title: '沙龙核心摘要', category: '活动', content: '简短摘要正文 80 字。' })).toBe('summary_note');
    expect(classifyDocRole({ title: '客户常见问答库', category: '客户资料', content: '详细回答内容'.repeat(100) })).toBe('general');
  });

  it('shouldSkipRoleConflict 屏蔽历史纪要 vs L0 真源、测试示例、日更草稿伪冲突，但保留两份有效业务口径对比', () => {
    const l0 = { title: '五天总课表（官方真源）', category: '课程' };
    const minutes = { title: '早会讨论纪要', category: '会议纪要', source: 'feishu:minutes:abc' };
    const singularMinute = { title: '客户沟通实录', category: '常规资料', source: 'feishu:minute:min_xyz789' };
    const sample = { title: '山野茶事定价', category: '演示示例' };
    const draft = { title: '临时草稿', category: '每日素材' };
    const general = { title: '行动营对外介绍', category: '产品与课程' };

    expect(shouldSkipRoleConflict(l0, minutes)).toBe(true);
    expect(shouldSkipRoleConflict(l0, singularMinute)).toBe(true);
    expect(shouldSkipRoleConflict(minutes, minutes)).toBe(true);
    expect(shouldSkipRoleConflict(l0, sample)).toBe(true);
    expect(shouldSkipRoleConflict(l0, draft)).toBe(true);
    expect(shouldSkipRoleConflict(l0, general)).toBe(false);
  });

  it('detectVersionChains 识别新旧演进链并把 L0/定稿排在最新真源首位', () => {
    const chains = detectVersionChains([
      {
        id: 'old-1',
        title: 'AI业务工作台五天总课表 v1 初稿',
        category: '产品与课程',
        updatedAt: '2026-12-01T10:00:00Z',
        content: '旧版课表',
      },
      {
        id: 'new-1',
        title: 'AI业务工作台五天总课表（官方真源最终定稿）',
        category: '产品与课程',
        updatedAt: '2026-12-08T10:00:00Z',
        content: '新版官方总课表完整正文',
      },
      {
        id: 'sample-1',
        title: '山野茶事总课表 v1',
        category: '演示示例',
        updatedAt: '2026-12-01T10:00:00Z',
      },
    ]);
    expect(chains).toHaveLength(1);
    expect(chains[0]!.canonical.id).toBe('new-1');
    expect(chains[0]!.superseded.map((s) => s.id)).toEqual(['old-1']);
  });

  it('detectFolderAnomalies 揪出平行重复目录与根目录游离文件且忽略测试示例', () => {
    const anomalies = detectFolderAnomalies([
      { id: 'f1', title: '定价策略', category: '我的业务/产品报价' },
      { id: 'f2', title: '产品手册', category: '产品与服务/产品报价' },
      { id: 'f3', title: '随手丢进来的文件', category: '' },
      { id: 'f4', title: '山野茶事测试文档', category: '' },
    ]);
    expect(anomalies.rootStrays.map((r) => r.id)).toEqual(['f3']);
    expect(anomalies.parallelFolders).toHaveLength(1);
    expect(anomalies.parallelFolders[0]!.reason).toContain('产品报价');
  });

  it('收紧同级平行目录检测：不误报仅共享两字前缀的合法分工目录，但继续揪出真重复目录与跨分支同名分层', () => {
    expect(areNearDuplicateSiblingLeaves('直播逐字稿', '直播备课')).toBe(false);
    expect(areNearDuplicateSiblingLeaves('直播逐字稿', '直播氛围组话术')).toBe(false);
    expect(areNearDuplicateSiblingLeaves('产品资料', '产品文档')).toBe(true);
    expect(areNearDuplicateSiblingLeaves('成交话术', '成交话术库')).toBe(true);
    expect(areNearDuplicateSiblingLeaves('产品报价表', '产品报价单')).toBe(true);

    const anomalies = detectFolderAnomalies([
      { id: 'd1', title: '第一天逐字稿', category: '课程资料/直播逐字稿' },
      { id: 'd2', title: '第一天备课提纲', category: '课程资料/直播备课' },
      { id: 'd3', title: '暖场互动话术', category: '课程资料/直播氛围组话术' },
      { id: 'd4', title: '交付版逐字稿', category: '流程方法/课程交付/直播逐字稿' },
      { id: 'd5', title: '产品说明A', category: '我的业务/产品资料' },
      { id: 'd6', title: '产品说明B', category: '我的业务/产品文档' },
    ]);

    expect(anomalies.parallelFolders).toHaveLength(2);
    const reasons = anomalies.parallelFolders.map((p) => `${p.primary}|${p.duplicate}|${p.reason}`);
    expect(reasons.some((r) => r.includes('直播逐字稿') && r.includes('末级目录名'))).toBe(true);
    expect(reasons.some((r) => r.includes('产品资料') && r.includes('产品文档'))).toBe(true);
    expect(reasons.some((r) => r.includes('直播备课') || r.includes('直播氛围组话术'))).toBe(false);
  });

  it('detectFolderAnomalies 揪出非预置的零文件空目录（如 Day2），且不误报预置一级目录或非空父目录', () => {
    const anomalies = detectFolderAnomalies(
      [{ id: 'd1', title: '2026-12-09｜直播逐字稿', category: '课程资料/直播逐字稿' }],
      ['我的业务', '案例', '课程资料', 'Day2', '课程资料/废弃空目录'],
    );
    expect(anomalies.emptyFolders).toEqual(['Day2', '课程资料/废弃空目录']);
  });
});
