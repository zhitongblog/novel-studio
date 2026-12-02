// 本机中国古诗词资源库与智能引诗引擎（零依赖、全离线毫秒级检索）
//
// 综合学习 GitHub 开源古诗词 API 最佳实践：
//   - palemoky/chinese-poetry-api（诗泉）：REST + MCP 工具化检索、朝代/作者/体裁过滤、飞花令
//   - jinrishici（今日诗词）& xenv/gushici：场景意象智能推荐 + 高频名句精选
//   - aopao/chinese-gushiwen & chinese-poetry/chinese-poetry：全量离线语料沉淀
//
// 面向网文/小说写作的专属增强：
//   1. 朝代防穿越门禁（inferBookMaxDynasty）：历史/架空小说自动锁定朝代上限，
//      例如写秦汉绝不推李白苏轼、写三国不推唐宋、写大宋不推明清。
//   2. 克制引诗策略（buildPoetryPromptSection）：点睛而不掉书袋，防 AI 酸腐味。

import fs from 'node:fs';
import path from 'node:path';
import { APP_DIR, HOME } from './paths.mjs';

export const DYNASTIES = [
  { key: '先秦', order: 1, aliases: ['先秦', '周', '春秋', '战国', '商', '夏'] },
  { key: '秦', order: 2, aliases: ['秦', '秦代', '秦朝', '大秦'] },
  { key: '两汉', order: 3, aliases: ['两汉', '汉', '汉代', '西汉', '东汉', '汉朝', '大汉', '楚汉'] },
  { key: '魏晋', order: 4, aliases: ['魏晋', '三国', '曹魏', '蜀汉', '东吴', '西晋', '东晋', '晋', '晋代'] },
  { key: '南北朝', order: 5, aliases: ['南北朝', '南朝', '北朝'] },
  { key: '隋', order: 6, aliases: ['隋', '隋代', '隋朝', '大隋'] },
  { key: '唐', order: 7, aliases: ['唐', '唐代', '唐朝', '大唐', '盛唐', '晚唐'] },
  { key: '五代', order: 8, aliases: ['五代', '五代十国', '南唐'] },
  { key: '宋', order: 9, aliases: ['宋', '宋代', '北宋', '南宋', '宋朝', '大宋', '金', '金朝', '辽'] },
  { key: '元', order: 10, aliases: ['元', '元代', '元朝', '大元'] },
  { key: '明', order: 11, aliases: ['明', '明代', '明朝', '大明'] },
  { key: '清', order: 12, aliases: ['清', '清代', '清朝', '大清'] },
  { key: '近现代', order: 13, aliases: ['近现代', '近代', '现代', '当代', '民国'] },
];

export function resolveDynastyOrder(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const s = String(raw || '').trim();
  if (!s || /^(不限|架空|all|any)$/i.test(s)) return 99;
  for (const d of DYNASTIES) {
    if (d.key === s || d.aliases.includes(s)) return d.order;
  }
  for (const d of DYNASTIES) {
    if (d.aliases.some(a => s.includes(a))) return d.order;
  }
  return 99;
}

export function dynastyNameByOrder(order) {
  const hit = DYNASTIES.find(d => d.order === order);
  return hit ? hit.key : '不限';
}

// 场景意象识别词典（与索引构建保持同源）
const SCENE_PATTERNS = [
  { scene: '边塞战争', re: /(边塞|战争|战场|沙场|铁马|金戈|征战|烽火|出征|将军|大军|兵马|攻城|血战|突围|伏击|胡人|匈奴|匈奴|北伐|军营|号角|关山|铁骑|兵锋)/ },
  { scene: '豪放壮志', re: /(豪放|壮志|凌云|沧海|破浪|青云|英雄|天下|霸业|雄心|登基|称帝|立志|破局|翻盘|野心|宏图|誓师|豪气|逆天|问鼎)/ },
  { scene: '朝堂权谋', re: /(朝堂|帝王|天子|宫阙|金殿|宰相|公卿|社稷|江山|大臣|奏折|权谋|朝会|御前|政变|弹劾|庙堂|圣旨|君臣|世家|皇权)/ },
  { scene: '江湖侠气', re: /(江湖|侠|剑|刀|客栈|镖局|武林|宗师|比武|拔剑|恩仇|孤舟|天涯|青衫|快意|门派|杀手|义气)/ },
  { scene: '酒宴酬唱', re: /(酒|宴|举杯|醉|酒馆|青梅|斟酒|对饮|敬酒|庆功|痛饮|酒席|茶楼|雅集)/ },
  { scene: '月夜孤寂', re: /(明月|月光|月色|深夜|孤灯|寒灯|独坐|长夜|星辰|夜半|守夜|清冷|静夜|月下)/ },
  { scene: '离别送行', re: /(离别|送别|告别|分别|远行|出城|送行|驿站|码头|长亭|分手|临别)/ },
  { scene: '思乡怀远', re: /(思乡|故乡|家乡|故园|乡愁|归乡|异乡|游子|漂泊|家书|思念)/ },
  { scene: '山水田园', re: /(山水|青山|绿水|烟雨|孤舟|渔|竹林|幽谷|清泉|远山|夕阳|村庄|田园|归隐|山林)/ },
  { scene: '咏史怀古', re: /(兴亡|遗迹|古今|赤壁|青史|旧朝|故国|史书|千古|往事|废墟|皇陵|王朝)/ },
  { scene: '禅意道心', re: /(修仙|道心|悟道|飞升|丹田|金丹|元婴|灵气|仙门|宗门|长生|太虚|道观|禅|佛|因果|天道|境界|顿悟)/ },
  { scene: '生死悲凉', re: /(生死|牺牲|阵亡|战死|诀别|悲愤|绝境|荒冢|断肠|凄凉|丧|葬|末路|血海|悲歌|遗言)/ },
  { scene: '相思情爱', re: /(相思|爱情|深情|红颜|佳人|心动|成亲|定情|执手|白头|柔情|婚约|思君)/ },
  { scene: '春景花鸟', re: /(春日|春风|春雨|桃花|杏花|梨花|清明|春色|花开|踏青)/ },
  { scene: '夏雨荷风', re: /(夏日|暴雨|骤雨|雷电|惊雷|荷花|盛夏|酷暑|大雨)/ },
  { scene: '秋风落叶', re: /(秋风|秋雨|落叶|深秋|重阳|菊花|寒霜|西风|萧瑟|秋夜)/ },
  { scene: '冬雪寒夜', re: /(大雪|飞雪|风雪|寒冬|雪夜|冰天|梅花|朔风|严寒|围炉|腊月)/ },
  { scene: '哲理警世', re: /(人心|世态|君子|修身|谋略|布局|局势|大道|底线|抉择|清醒|博弈|人性|道理)/ },
];

const IMAGERY_TOKENS = [
  '月', '雪', '风', '雨', '剑', '刀', '酒', '茶', '花', '梅', '竹', '松',
  '山', '水', '江', '海', '云', '雾', '霜', '秋', '春', '冬', '夜', '灯',
  '城', '关', '马', '舟', '船', '雁', '鹤', '龙', '虎', '血', '火', '烟',
  '梦', '泪', '琴', '棋', '书', '画', '钟', '鼓', '旗', '甲', '枪', '弓',
];

let _overrideDir = null;
let _cache = { dir: null, manifest: null, mingju: null, poems: null, authors: null };

export function setPoetryLibDir(dir) {
  _overrideDir = dir ? path.resolve(dir) : null;
  _cache = { dir: null, manifest: null, mingju: null, poems: null, authors: null };
}

export function resolvePoetryLibDir() {
  const candidates = [
    _overrideDir,
    process.env.STORYALTER_POETRY_DIR,
    path.resolve(APP_DIR, '..', 'poetry-lib'),
    path.join(HOME, 'StoryAlter', 'poetry-lib'),
    'D:\\PM\\storybook\\poetry-lib',
  ].filter(Boolean);
  for (const d of candidates) {
    if (fs.existsSync(path.join(d, 'index', 'mingju.json'))) return d;
  }
  return null;
}

function ensureCache() {
  const dir = resolvePoetryLibDir();
  if (!dir) return null;
  if (_cache.dir !== dir) {
    _cache = { dir, manifest: null, mingju: null, poems: null, authors: null };
  }
  return _cache;
}

function loadManifest() {
  const c = ensureCache();
  if (!c) return null;
  if (!c.manifest) {
    try {
      c.manifest = JSON.parse(fs.readFileSync(path.join(c.dir, 'index', 'manifest.json'), 'utf8'));
    } catch { c.manifest = null; }
  }
  return c.manifest;
}

function loadMingju() {
  const c = ensureCache();
  if (!c) return [];
  if (!c.mingju) {
    try {
      c.mingju = JSON.parse(fs.readFileSync(path.join(c.dir, 'index', 'mingju.json'), 'utf8'));
    } catch { c.mingju = []; }
  }
  return c.mingju;
}

function loadPoems() {
  const c = ensureCache();
  if (!c) return [];
  if (!c.poems) {
    const out = [];
    try {
      const raw = fs.readFileSync(path.join(c.dir, 'index', 'poems.jsonl'), 'utf8');
      for (const line of raw.split(/\r?\n/)) {
        if (!line) continue;
        try { out.push(JSON.parse(line)); } catch {}
      }
    } catch {}
    c.poems = out;
  }
  return c.poems;
}

function loadAuthors() {
  const c = ensureCache();
  if (!c) return [];
  if (!c.authors) {
    try {
      c.authors = JSON.parse(fs.readFileSync(path.join(c.dir, 'index', 'authors.json'), 'utf8'));
    } catch { c.authors = []; }
  }
  return c.authors;
}

// ── 1. 状态与统计 ─────────────────────────────────────────────────
export function poetryStats() {
  const dir = resolvePoetryLibDir();
  if (!dir) return { available: false, libraryDir: null, counts: { poems: 0, mingju: 0, authors: 0 } };
  const m = loadManifest();
  return {
    available: true,
    libraryDir: dir,
    builtAt: m?.builtAt || null,
    counts: m?.counts || { poems: loadPoems().length, mingju: loadMingju().length, authors: loadAuthors().length },
    poemsByDynasty: m?.poemsByDynasty || {},
    mingjuByDynasty: m?.mingjuByDynasty || {},
    mingjuByScene: m?.mingjuByScene || {},
    sources: m?.sources || [],
  };
}

export function listDynasties() {
  const m = loadManifest();
  return DYNASTIES.map(d => ({
    dynasty: d.key,
    order: d.order,
    poemCount: m?.poemsByDynasty?.[d.key] || 0,
    mingjuCount: m?.mingjuByDynasty?.[d.key] || 0,
  }));
}

// ── 2. 诗人检索 ───────────────────────────────────────────────────
export function searchAuthors({ q = '', dynasty = '', page = 1, pageSize = 20 } = {}) {
  const all = loadAuthors();
  const kw = String(q || '').trim();
  const dynOrder = dynasty ? resolveDynastyOrder(dynasty) : 0;
  const filtered = all.filter(a => {
    if (dynOrder > 0 && dynOrder < 99 && a.dynastyOrder !== dynOrder) return false;
    if (kw && !a.name.includes(kw) && !a.bio.includes(kw)) return false;
    return true;
  });
  if (kw) {
    const rank = (a) => (a.name === kw ? 0 : a.name.startsWith(kw) ? 1 : a.name.includes(kw) ? 2 : 3);
    filtered.sort((a, b) => rank(a) - rank(b));
  }
  const p = Math.max(1, Number(page) || 1);
  const ps = Math.min(100, Math.max(1, Number(pageSize) || 20));
  const start = (p - 1) * ps;
  return {
    total: filtered.length,
    page: p,
    pageSize: ps,
    items: filtered.slice(start, start + ps),
  };
}

// ── 3. 全文诗词检索（对齐 palemoky/chinese-poetry-api） ────────────
export function searchPoems({
  q = '',
  author = '',
  dynasty = '',
  maxDynasty = '',
  tag = '',
  scene = '',
  field = 'all',
  page = 1,
  pageSize = 10,
} = {}) {
  const all = loadPoems();
  const kw = String(q || '').trim();
  const au = String(author || '').trim();
  const tg = String(tag || '').trim();
  const sc = String(scene || '').trim();
  const exactOrder = dynasty ? resolveDynastyOrder(dynasty) : 0;
  const maxOrder = maxDynasty ? resolveDynastyOrder(maxDynasty) : 99;

  const hits = [];
  for (const p of all) {
    if (exactOrder > 0 && exactOrder < 99 && p.dynastyOrder !== exactOrder) continue;
    if (maxOrder < 99 && (p.dynastyOrder > maxOrder || p.dynastyOrder >= 99)) continue;
    if (au && !p.author.includes(au)) continue;
    if (tg && !(p.tags || []).some(t => t.includes(tg))) continue;
    if (sc && !(p.scenes || []).includes(sc)) continue;
    if (kw) {
      if (field === 'title' && !p.title.includes(kw)) continue;
      else if (field === 'author' && !p.author.includes(kw)) continue;
      else if (field === 'content' && !p.content.includes(kw)) continue;
      else if (!p.title.includes(kw) && !p.author.includes(kw) && !p.content.includes(kw) && !(p.tags || []).some(t => t.includes(kw))) continue;
    }
    hits.push(p);
  }
  const pg = Math.max(1, Number(page) || 1);
  const ps = Math.min(50, Math.max(1, Number(pageSize) || 10));
  const start = (pg - 1) * ps;
  return {
    total: hits.length,
    page: pg,
    pageSize: ps,
    items: hits.slice(start, start + ps),
  };
}

// ── 4. 名句检索与飞花令（对齐 jinrishici / xenv/gushici） ──────────
export function searchMingju({
  q = '',
  author = '',
  dynasty = '',
  maxDynasty = '',
  scene = '',
  char = '',
  limit = 10,
} = {}) {
  const all = loadMingju();
  const kw = String(q || '').trim();
  const au = String(author || '').trim();
  const sc = String(scene || '').trim();
  const ch = String(char || '').trim().slice(0, 1);
  const exactOrder = dynasty ? resolveDynastyOrder(dynasty) : 0;
  const maxOrder = maxDynasty ? resolveDynastyOrder(maxDynasty) : 99;

  const hits = [];
  for (const m of all) {
    if (exactOrder > 0 && exactOrder < 99 && m.dynastyOrder !== exactOrder) continue;
    if (maxOrder < 99 && (m.dynastyOrder > maxOrder || m.dynastyOrder >= 99)) continue;
    if (au && !m.author.includes(au)) continue;
    if (sc && !(m.scenes || []).includes(sc)) continue;
    if (ch && !m.line.includes(ch)) continue;
    if (kw && !m.line.includes(kw) && !m.author.includes(kw) && !m.title.includes(kw) && !(m.tags || []).some(t => t.includes(kw))) continue;
    hits.push(m);
  }
  const lim = Math.min(100, Math.max(1, Number(limit) || 10));
  return { total: hits.length, items: hits.slice(0, lim) };
}

// ── 5. 随机抽诗 / 飞花令 ──────────────────────────────────────────
export function randomPoetry({
  dynasty = '',
  maxDynasty = '',
  author = '',
  tag = '',
  scene = '',
  char = '',
  scope = 'mingju',
} = {}) {
  if (scope === 'poems') {
    const res = searchPoems({ q: char, author, dynasty, maxDynasty, tag, scene, field: char ? 'content' : 'all', page: 1, pageSize: 200 });
    if (!res.items.length) return null;
    return res.items[Math.floor(Math.random() * res.items.length)];
  }
  const res = searchMingju({ q: tag, author, dynasty, maxDynasty, scene, char, limit: 200 });
  if (!res.items.length) return null;
  return res.items[Math.floor(Math.random() * res.items.length)];
}

// ── 6. 朝代防穿越推断：按书名/题材/设定自动锁死最早时代上限 ────────
export function inferBookMaxDynasty(book = {}, bibleText = '') {
  const title = String(book?.title || '');
  const genre = String(book?.genre || '');
  const header = `${title} ${genre} ${String(bibleText || '').slice(0, 1200)}`;

  // 现代 / 科幻 / 都市 / 重生近代 / 修仙架空 → 不限朝代
  if (/(科幻|赛博|末世|星际|都市|重生94|199\d|20\d\d|现代|职场|外卖|动物园|硅基|考场|被裁|修仙|修真|玄幻|仙门|神魔|网游)/.test(`${title} ${genre}`)) {
    return { maxDynasty: '不限', maxOrder: 99, historical: false };
  }
  // 精准历史朝代识别（先检查书名+题材，再看设定前段）
  const rules = [
    { re: /(商周|封神|春秋|战国|始皇前|先秦|大秦帝国前)/, dynasty: '先秦', order: 1 },
    { re: /(大秦|秦朝|秦二世|胡亥|秦始皇|嬴政|咸阳.*扶苏|秦末)/, dynasty: '秦', order: 2 },
    { re: /(楚汉|汉朝|大汉|西汉|东汉|刘邦|韩信|项羽|霍去病|卫青|汉武帝|王莽)/, dynasty: '两汉', order: 3 },
    { re: /(三国|诸葛亮|曹操|刘备|孙权|赤壁|魏晋|东晋|西晋|司马懿|建安)/, dynasty: '魏晋', order: 4 },
    { re: /(南北朝|北魏|南梁|萧衍|兰陵王)/, dynasty: '南北朝', order: 5 },
    { re: /(大隋|隋朝|隋炀帝|杨广)/, dynasty: '隋', order: 6 },
    { re: /(大唐|唐朝|盛唐|安史|李世民|武则天|长安十二|贞观|开元)/, dynasty: '唐', order: 7 },
    { re: /(五代|十国|南唐|李煜|后周)/, dynasty: '五代', order: 8 },
    { re: /(大宋|宋朝|北宋|南宋|文天祥|岳飞|岳雷|赵匡胤|靖康|崖山|汴梁|临安|水浒)/, dynasty: '宋', order: 9 },
    { re: /(大元|元朝|忽必烈|成吉思汗)/, dynasty: '元', order: 10 },
    { re: /(大明|明朝|朱元璋|朱棣|崇祯|万历|嘉靖|永乐|土木堡|锦衣卫|大明登基)/, dynasty: '明', order: 11 },
    { re: /(大清|清朝|康熙|雍正|乾隆|嘉庆|晚清|咸丰)/, dynasty: '清', order: 12 },
  ];
  for (const r of rules) {
    if (r.re.test(`${title} ${genre}`)) return { maxDynasty: r.dynasty, maxOrder: r.order, historical: true };
  }
  if (/(历史|权谋|架空历史|争霸|朝堂|宫廷)/.test(`${title} ${genre}`)) {
    for (const r of rules) {
      if (r.re.test(header)) return { maxDynasty: r.dynasty, maxOrder: r.order, historical: true };
    }
    return { maxDynasty: '不限', maxOrder: 99, historical: true };
  }
  return { maxDynasty: '不限', maxOrder: 99, historical: false };
}

// ── 7. 写作场景智能引诗推荐 ───────────────────────────────────────
export function detectScenesFromText(text = '') {
  const s = String(text || '');
  const hits = [];
  for (const p of SCENE_PATTERNS) {
    const m = s.match(new RegExp(p.re.source, 'g'));
    if (m && m.length) hits.push({ scene: p.scene, weight: Math.min(4, m.length) });
  }
  hits.sort((a, b) => b.weight - a.weight);
  return hits;
}

export function recommendForScene({
  text = '',
  book = null,
  bible = '',
  maxDynasty = '',
  limit = 4,
} = {}) {
  const all = loadMingju();
  if (!all.length) return { available: false, maxDynasty: '不限', maxOrder: 99, scenes: [], items: [] };

  const era = maxDynasty
    ? { maxDynasty, maxOrder: resolveDynastyOrder(maxDynasty), historical: resolveDynastyOrder(maxDynasty) < 99 }
    : inferBookMaxDynasty(book || {}, bible);

  const detectedScenes = detectScenesFromText(text);
  const sceneWeightMap = new Map(detectedScenes.map(x => [x.scene, x.weight]));
  const activeTokens = IMAGERY_TOKENS.filter(tok => text.includes(tok));

  const scored = [];
  for (const m of all) {
    // 严格朝代门禁：历史小说绝不放过未知朝代或更晚朝代的诗词
    if (era.maxOrder < 99) {
      if (m.dynastyOrder > era.maxOrder || m.dynastyOrder >= 99) continue;
    }
    let score = 0;
    const matchedScenes = [];
    for (const sc of (m.scenes || [])) {
      const w = sceneWeightMap.get(sc);
      if (w) {
        score += 10 + w * 3;
        matchedScenes.push(sc);
      }
    }
    let imgHits = 0;
    for (const tok of activeTokens) {
      if (m.line.includes(tok)) imgHits++;
    }
    score += Math.min(4, imgHits) * 3;
    if (score === 0) continue;

    // 经典度加权（rank 越靠前越家喻户晓，读者一眼能懂）
    const popBoost = m.rank <= 300 ? 6 : m.rank <= 1500 ? 4 : m.rank <= 4000 ? 2 : 0;
    // 简洁加权（网文引用 10–32 字最自然，过长反而像掉书袋）
    const lenBoost = m.line.length >= 10 && m.line.length <= 32 ? 3 : 0;
    // 轻度降权纪传体散文叙事节选（如《苏武传(节选)》），优先推荐韵文诗词与千古名篇
    const prosePenalty = /(节选|列传|本纪|世家|苏武传|廉颇蔺相如)/.test(m.title || '') ? -12 : 0;
    score += popBoost + lenBoost + prosePenalty;
    if (score <= 0) continue;
    scored.push({ ...m, score, matchedScenes });
  }

  scored.sort((a, b) => b.score - a.score || a.rank - b.rank);

  // 作者去重多样性挑选（同一推荐列表尽量不重复同一作者，提升选择面）
  const lim = Math.min(12, Math.max(1, Number(limit) || 4));
  const picked = [];
  const usedAuthors = new Set();
  for (const item of scored) {
    if (item.author !== '佚名' && usedAuthors.has(item.author)) continue;
    picked.push(item);
    usedAuthors.add(item.author);
    if (picked.length >= lim) break;
  }
  if (picked.length < lim) {
    for (const item of scored) {
      if (picked.includes(item)) continue;
      picked.push(item);
      if (picked.length >= lim) break;
    }
  }

  return {
    available: true,
    maxDynasty: era.maxDynasty,
    maxOrder: era.maxOrder,
    historical: era.historical,
    scenes: detectedScenes.slice(0, 4).map(x => x.scene),
    items: picked.map(({ line, author, title, dynasty, dynastyOrder, matchedScenes, rank }) => ({
      line,
      author,
      title,
      dynasty,
      dynastyOrder,
      matchedScenes,
      rank,
    })),
  };
}

// ── 8. 为 StoryAlter 写作上下文包生成克制、高契合度的引诗参考块 ────
export function buildPoetryPromptSection(book = {}, { bible = '', outlineText = '', lastTail = '' } = {}) {
  if (!resolvePoetryLibDir()) return { promptBlock: '', meta: null };
  // 允许单书在 book.poetry === false 时显式关闭
  if (book?.poetry === false) return { promptBlock: '', meta: null };

  const titleGenre = `${book?.title || ''} ${book?.genre || ''}`;
  const isClassicFit = /(历史|权谋|古言|武侠|仙侠|修仙|修真|玄幻|民俗|志怪|守夜|国术|宫廷|架空|三国|大宋|大唐|大明|大秦|汉)/.test(titleGenre);
  const queryText = `${outlineText ? outlineText.slice(0, 1800) : ''}\n${lastTail ? lastTail.slice(-900) : ''}`;
  const rec = recommendForScene({
    text: queryText,
    book,
    bible,
    limit: isClassicFit ? 4 : 3,
  });

  if (!rec.available || !rec.items.length) return { promptBlock: '', meta: rec };
  // 非古风/历史/仙侠题材（如纯科幻、都市职场）只有在场景意象命中 >= 2 类时才轻度提示，避免硬凑
  if (!isClassicFit && rec.scenes.length < 2) return { promptBlock: '', meta: rec };

  const eraNote = rec.maxOrder < 99
    ? `【时代防穿越红线：本书背景不晚于「${rec.maxDynasty}」，严禁引用晚于${rec.maxDynasty}的任何诗词！】`
    : '【时代不限，但须贴合人物身份与语境】';

  const lines = rec.items.map(
    it => `· 「${it.line}」——${it.dynasty}·${it.author}《${it.title}》`
  );

  const promptBlock =
    `## 古诗词意境参考（本机诗词库按本批剧情自动匹配，点睛可选、严禁硬塞）\n` +
    `${eraNote}\n` +
    `- 匹配意境：${rec.scenes.join(' / ') || '综合意境'}\n` +
    `${lines.join('\n')}\n` +
    `- 引诗纪律：① 宁缺毋滥，全批 0–1 处即可，切忌每章硬背诗变成掉书袋；② 只在酒宴、出征、雪夜独行、文人/谋士/修士对话或卷章题记等恰逢其境处自然化用或摘引；③ 确保字句与出处准确无误。`;

  return { promptBlock, meta: rec };
}
