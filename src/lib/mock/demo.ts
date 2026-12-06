import type { Note, ResultItem, TaskStep } from "./types";

// 以下全部为示例数据，非真实客户成果。
export const DEMO_TASK_ID = "xhs-week";
export const DEMO_BRAND = "山野茶事（示例品牌）";

export const DEMO_INPUT =
  "我们是做手工冷泡茶的小品牌，想在小红书上做一周的内容来吸引新客户。产品资料我放附件里了，帮我出一周的内容计划和每篇的文案。";

export const DEMO_FILE = { name: "山野茶事-产品介绍.pdf", size: "2.3 MB" };

export const EXAMPLES = [
  { label: "给一位线索出获客试做结果", text: "我有一位线索填的诊断表，已经放进知识库了。帮我给他出一份获客试做结果，让他先看到具体效果。" },
  { label: "整理客户聊天记录里的需求", text: "我粘贴一段和客户的聊天记录，帮我整理出客户真正想要什么，以及下一步怎么跟进。" },
  { label: "准备一份销售方案", text: "下周要见一个企业客户，帮我根据他们的情况准备一份简洁的合作方案。" },
  { label: "写一周小红书获客内容", text: "帮我按我的知识库写一周的小红书内容，吸引新客户来咨询。" },
];

export const UNDERSTANDING = {
  goal: "在小红书发一周（7 篇）笔记，让更多喜欢健康饮品的年轻人知道山野茶事，并愿意私信咨询或下单。",
  materials: [
    "产品介绍.pdf：3 款冷泡茶（白桃乌龙、桂花红茶、茉莉绿茶）",
    "品牌故事：创始人在福建茶山长大，坚持手工拼配",
    "价格：每盒 6 包，59–79 元",
  ],
  deliverables: ["一周内容计划表（7 天，每天主题和目的）", "7 篇可直接发布的笔记文案（标题、正文、话题）", "每篇的配图建议"],
  plan: ["读完产品资料，提炼最打动人的卖点", "定下一周的内容方向和节奏", "逐篇撰写笔记", "给每篇配上拍图建议", "交给你逐篇确认，你说发才发"],
};

export const QUESTION = {
  text: "这一周想重点推哪一款？",
  why: "资料里有 3 款产品，一周集中推一款更容易让人记住。",
  options: ["白桃乌龙（最畅销）", "桂花红茶（秋冬新品）", "三款轮流推"],
};

export const INITIAL_STEPS: TaskStep[] = [
  { id: "s1", title: "读产品资料，提炼卖点", detail: "从产品介绍里找出最打动年轻人的 3 个点", status: "todo" },
  { id: "s2", title: "定下一周内容方向", detail: "安排每天发什么、为了什么", status: "todo" },
  { id: "s3", title: "撰写 7 篇笔记", detail: "标题、正文、话题标签", status: "todo" },
  { id: "s4", title: "整理配图建议", detail: "每篇该拍什么、怎么拍", status: "todo" },
  { id: "s5", title: "等你确认后发布", detail: "AI 不会自己发出去", status: "todo" },
];

export const SELLING_POINTS = [
  "冷水泡 4 小时即可，上班族早上放进杯里，中午就能喝",
  "0 糖 0 添加，茶叶是福建茶山手工拼配",
  "白桃乌龙有真实果香，颜值高、适合拍照",
];

export const NOTES: Note[] = [
  { id: "n1", day: "周一", title: "打工人续命水，我终于找到了不胖的那一杯", hook: "痛点开场", body: "每天下午三点必喝奶茶的我，这个月换成了冷泡茶……早上丢一包进杯子，中午就有淡淡白桃香。", tags: ["#打工人日常", "#冷泡茶", "#0糖饮品"], imageIdea: "工位桌面 + 透明杯里的冷泡茶，自然光" },
  { id: "n2", day: "周二", title: "在福建茶山长大的人，做了一包冷泡茶", hook: "品牌故事", body: "创始人小时候跟着外婆在茶山采茶，长大后想让城市里的人也喝到那种干净的味道。", tags: ["#品牌故事", "#福建茶", "#手工"], imageIdea: "茶山风景 + 手工拼配过程" },
  { id: "n3", day: "周三", title: "59 元喝一周，比奶茶便宜一半", hook: "价格对比", body: "算了一笔账：一周 5 杯奶茶 150 元，一盒冷泡茶 59 元能喝 6 天……", tags: ["#省钱攻略", "#平替"], imageIdea: "奶茶杯 vs 冷泡茶的对比图" },
  { id: "n4", day: "周四", title: "3 步做出颜值超高的白桃乌龙冰茶", hook: "教程", body: "1. 一包茶 + 500ml 冷水 2. 冷藏 4 小时 3. 加冰块和一片白桃，完成！", tags: ["#饮品教程", "#夏日饮品"], imageIdea: "三步分镜图，俯拍" },
  { id: "n5", day: "周五", title: "周末野餐带什么？这杯被朋友追着要链接", hook: "场景种草", body: "野餐垫上摆一瓶粉粉的白桃乌龙，朋友第一句话就是“这是什么？”", tags: ["#野餐", "#周末去哪儿"], imageIdea: "草地野餐布景，玻璃瓶装茶" },
  { id: "n6", day: "周六", title: "我们收到的 20 条真实反馈（不吹不黑）", hook: "口碑", body: "整理了老顾客的反馈，有夸的，也有说不够甜的，我们都放上来。", tags: ["#真实测评", "#冷泡茶"], imageIdea: "反馈截图拼图（需用你的真实反馈替换）" },
  { id: "n7", day: "周日", title: "评论区抽 10 位送新品桂花红茶", hook: "互动", body: "说说你最想在什么时候喝一杯冷泡茶，抽 10 位送桂花红茶体验装。", tags: ["#抽奖", "#新品"], imageIdea: "桂花红茶礼盒平铺" },
];

export const PAST_RESULTS: ResultItem[] = [
  { id: "r-old-1", taskId: "old-1", business: "客户经营", title: "老客户回访名单与话术", kind: "客户资料", createdAt: "2026-11-28", summary: "32 位三个月未复购的老客户，按喜好分成 3 组，每组一段回访话术。", content: "第 1 组：喜欢白桃乌龙（14 位）\n话术：好久不见～新一批白桃乌龙到了，给您留了一盒……\n\n第 2 组：买过礼盒（10 位）\n……", sample: true },
  { id: "r-old-2", taskId: "old-2", business: "销售准备", title: "企业下午茶合作方案", kind: "文档", createdAt: "2026-11-20", summary: "给 50 人规模公司的每周下午茶方案，含报价区间和试喝安排。", content: "一、合作方式：每周一次配送……\n二、报价区间：每人每周 12–18 元……\n三、试喝安排：首周免费……", sample: true },
];

// 示例SOP的固定产出：仅用于带“示例”标记的任务，不经过 AI，也不是任何真实客户的成果。
export const SAMPLE_TITLE = "一周小红书获客内容（示例）";
export const SAMPLE_STEP_OUTPUTS: Record<string, { title: string; summary: string; content: string; items: { title: string; body: string }[] }> = {
  s1: { title: "产品卖点梳理（示例）", summary: "示例卖点，不代表真实产品。", content: "", items: SELLING_POINTS.map((p, i) => ({ title: `卖点 ${i + 1}`, body: p })) },
  s2: { title: "一周内容计划（示例）", summary: "示例计划：每天发什么、为了什么。", content: "", items: NOTES.map((n) => ({ title: `${n.day} · ${n.hook}`, body: n.title })) },
  s3: { title: "7 篇小红书笔记文案（示例）", summary: "示例文案，每篇一张卡，可以单独修改。", content: "", items: NOTES.map((n) => ({ title: `${n.day}｜${n.title}`, body: `${n.body}\n${n.tags.join(" ")}` })) },
  s4: { title: "配图建议（示例）", summary: "示例：每篇该拍什么。", content: "", items: NOTES.map((n) => ({ title: `${n.day} 的配图`, body: n.imageIdea })) },
};
