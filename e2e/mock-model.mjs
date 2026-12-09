// 回归用的模拟模型服务（OpenAI 兼容、流式）：不花钱、结果固定。
// 它读系统提示词末尾的 JSON Schema，按结构生成一份合法输出；常见的几类调用给了更像样的固定内容。
import { createServer } from 'node:http';

const port = Number(process.env.MOCK_MODEL_PORT ?? 8791);
function gen(schema, hint = '', i = 0) {
  const type = Array.isArray(schema.type) ? schema.type : [schema.type];
  if (type.includes('null')) return null;
  if (schema.enum) return schema.enum[0];
  switch (type[0]) {
    case 'object': return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([k, v]) => [k, gen(v, k, i)]));
    case 'array': return [];
    case 'boolean': return false;
    case 'integer': case 'number': return 1;
    default: return hint === 'outputPath' ? '' : `模拟${hint}${i ? i : ''}`;
  }
}
const STEP = (title, o = {}) => ({ title, detail: `${title}的具体做法`, kind: 'work', requiresConfirmation: false, pauseOnQuestion: false, needs: [], ask: '', output: '内容', outputName: title, outputPath: '', skill_ids: [], ...o });
function answer(system, user) {
  const at = system.lastIndexOf('JSON Schema：');
  const schema = JSON.parse(system.slice(at + 'JSON Schema：'.length).trim());
  const out = gen(schema);
  const props = schema.properties ?? {};
  if ('sop_why' in props) Object.assign(out, {
    title: '回归：三条朋友圈', goal: '写三条朋友圈文案', known: [], deliverables: ['三条朋友圈文案'], playbook: null, adapt: false, sop_why: '还没有合适的 SOP，先拟一套',
    execution_mode: 'sop', sop_title: '', proposed_skills: [],
    steps: [STEP('定切入角度', { requiresConfirmation: true, output: '文档' }), STEP('写三条朋友圈', { ask: '补充今天的真实素材', requiresConfirmation: true, outputPath: '内容素材/朋友圈' })],
    material_ids: [], question: null, question_why: '', options: [], project: '回归测试', priority: 'medium', horizon: 'short',
  });
  // 已有同名 SOP 时直接引用它，验证“复用而不是新建”。
  if ('sop_why' in props) { const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22})[^{}]{0,200}回归朋友圈 SOP|回归朋友圈 SOP[^{}]{0,200}?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f-]{22})/.exec(user); const id = m?.[1] ?? m?.[2]; if (id) { out.playbook = id; out.steps = []; out.title = '回归：第二件事'; out.sop_why = '已有同类 SOP，直接引用'; } }
  if ('items' in props && 'questions' in props) Object.assign(out, { title: '模拟成果', summary: '模拟摘要', questions: [], items: /写三条朋友圈.{0,12}现在做这一步/.test(user) ? [1, 2, 3].map((n) => ({ title: `朋友圈第 ${n} 条`, body: `**第 ${n} 条正文**\n\n- 要点一\n- 要点二` })) : [{ title: '切入角度', body: '# 切入角度\n\n从老板的真实卡点切入。' }] });
  // 占位回归：前两步不用确认但资料不足，应该先占位往下走，到“定稿”再一起问；当场停回归用独立步骤名避免与前一套查重冲突。
  if (/占位回归/.test(user)) {
    const strict = /当场停/.test(user);
    if ('sop_why' in props) Object.assign(out, strict
      ? { title: '回归：当场停', playbook: null, sop_why: '先拟一套', steps: [STEP('核对报价口径'), STEP('起草通知'), STEP('终审发布', { requiresConfirmation: true })] }
      : { title: '回归：占位', playbook: null, sop_why: '先拟一套', steps: [STEP('整理素材'), STEP('写初稿'), STEP('定稿', { requiresConfirmation: true })] });
    const now = /(整理素材|写初稿|定稿|核对报价口径|起草通知|终审发布)（现在做这一步）/.exec(user)?.[1];
    if ('items' in props && 'questions' in props && now) Object.assign(out, (now === '整理素材' || now === '核对报价口径')
      ? (/\[IMAGE_URL\]/.test(user) && /399/.test(user)
        ? { items: [{ title: '素材一', body: '原帖骨架。价格：399元（已结合补充资料和图片确认）' }], questions: [] }
        : { items: [{ title: '素材一', body: '原帖骨架。价格：【待补充：客单价】' }], questions: ['客单价是多少？'] })
      : (now === '写初稿' || now === '起草通知') ? { items: [{ title: '初稿一', body: '第一条初稿' }, { title: '初稿二', body: '第二条初稿，配图：【待补充：配图】' }], questions: ['用哪张配图？'] }
      : { items: [{ title: '定稿一', body: '第一条定稿' }], questions: [] });
  }
  if ('reply' in props) {
    Object.assign(out, { reply: '模拟回答', suggestions: ['下一步做什么'], sop_action: 'none', sop_title: '', sop_purpose: '', sop_steps: [], sop_note: '' });
    if (/起草|创建|新建.*SOP|SOP.*起草|SOP.*创建/i.test(user)) {
      Object.assign(out, {
        reply: '已经按你的需求起草了一套朋友圈日更 SOP 方案，点下面确认创建就能直接去试跑。',
        suggestions: ['调整第 2 步要求', '改成每天发 3 条'],
        sop_action: 'create',
        sop_title: '助手起草：朋友圈日更',
        sop_purpose: '每天需要发朋友圈时，按素材对齐、写初稿、口味预审的顺序出稿。',
        sop_note: '结合参考草稿与知识库起草的 3 步试跑版',
        sop_steps: [
          STEP('对齐今日素材', { ask: '贴上今天的真实素材或参考原帖', pauseOnQuestion: true, output: '文档' }),
          STEP('写朋友圈初稿', { needs: ['business', 'knowledge'], output: '内容' }),
          STEP('口味预审并定稿', { requiresConfirmation: true, needs: ['business', 'knowledge'], output: '内容', outputPath: '内容素材/朋友圈' }),
        ],
      });
    }
  }
  if ('content' in props && 'note' in props) Object.assign(out, { content: '改写后的内容（模拟）', note: '按要求改了语气' });
  if ('isNewFolder' in props && 'reason' in props) Object.assign(out, { category: '内容素材/朋友圈', isNewFolder: true, reason: '这条内容属于朋友圈转化素材，建议建子目录归档。', alternatives: ['内容素材', '成交话术'] });
  if ('steps' in props && !('sop_why' in props) && !('reply' in props)) Object.assign(out, { title: '模拟 SOP', steps: [STEP('第一步'), STEP('第二步', { requiresConfirmation: true })] });
  return JSON.stringify(out);
}
createServer((req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/chat/completions')) { res.writeHead(404).end(); return; }
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    try {
      const { messages } = JSON.parse(body);
      const textOf = (c) => typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p.type === 'text' ? p.text : p.type === 'image_url' ? '[IMAGE_URL]' : '').join('\n') : '';
      const text = answer(messages.find((m) => m.role === 'system')?.content ?? '', messages.filter((m) => m.role === 'user').map((m) => textOf(m.content)).join('\n'));
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      for (let i = 0; i < text.length; i += 60) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(i, i + 60) } }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } catch (e) { res.writeHead(500).end(String(e)); }
  });
}).listen(port, '127.0.0.1', () => console.log(`模拟模型服务已启动：http://127.0.0.1:${port}/v1`));
