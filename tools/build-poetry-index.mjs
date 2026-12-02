#!/usr/bin/env node
// 构建本机中国古诗词统一索引库（D:\PM\storybook\poetry-lib\index\）
// 数据源：
//   1. aopao/chinese-gushiwen（1万首精选古诗文含标签/注释/译文/赏析 + 1万条精选名句 + 4千位诗人）
//   2. chinese-poetry/chinese-poetry（诗经/楚辞/曹操诗集/水墨唐诗/唐诗三百首/宋词三百首/元曲/纳兰性德/论语/四书/增广贤文/幽梦影）
//
// 用法：node tools/build-poetry-index.mjs [poetryLibDir]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_LIB_DIR = path.resolve(__dirname, '..', '..', 'poetry-lib');
const LIB_DIR = path.resolve(process.argv[2] || process.env.STORYALTER_POETRY_DIR || DEFAULT_LIB_DIR);
const RAW_GW = path.join(LIB_DIR, 'raw', 'gushiwen');
const RAW_CP = path.join(LIB_DIR, 'raw', 'chinese-poetry');
const IDX_DIR = path.join(LIB_DIR, 'index');

// 朝代标准映射与时间序（用于历史/架空小说防穿越校验）
export const DYNASTY_TABLE = [
  { key: '先秦', order: 1, aliases: ['先秦', '周', '春秋', '战国', '商', '夏'] },
  { key: '秦', order: 2, aliases: ['秦', '秦代', '秦朝'] },
  { key: '两汉', order: 3, aliases: ['两汉', '汉', '汉代', '西汉', '东汉', '汉朝'] },
  { key: '魏晋', order: 4, aliases: ['魏晋', '三国', '魏', '蜀', '吴', '西晋', '东晋', '晋', '晋代'] },
  { key: '南北朝', order: 5, aliases: ['南北朝', '南朝', '北朝', '刘宋', '南齐', '南梁', '陈', '北魏', '北周'] },
  { key: '隋', order: 6, aliases: ['隋', '隋代', '隋朝'] },
  { key: '唐', order: 7, aliases: ['唐', '唐代', '唐朝', '初唐', '盛唐', '中唐', '晚唐'] },
  { key: '五代', order: 8, aliases: ['五代', '五代十国', '南唐', '后蜀', '前蜀'] },
  { key: '宋', order: 9, aliases: ['宋', '宋代', '北宋', '南宋', '宋朝'] },
  { key: '金', order: 9, aliases: ['金', '金朝', '金代', '辽', '辽代'] },
  { key: '元', order: 10, aliases: ['元', '元代', '元朝'] },
  { key: '明', order: 11, aliases: ['明', '明代', '明朝'] },
  { key: '清', order: 12, aliases: ['清', '清代', '清朝'] },
  { key: '近现代', order: 13, aliases: ['近现代', '近代', '现代', '当代', '民国'] },
];

export function normalizeDynasty(raw) {
  const s = String(raw || '').trim();
  if (!s) return { dynasty: '未知', order: 99 };
  for (const d of DYNASTY_TABLE) {
    if (d.aliases.includes(s)) return { dynasty: d.key, order: d.order };
  }
  for (const d of DYNASTY_TABLE) {
    if (d.aliases.some(a => s.includes(a))) return { dynasty: d.key, order: d.order };
  }
  return { dynasty: s, order: 99 };
}

// 18 类写作场景/意象自动标注词典（融合今日诗词情境分类 + CCPD + 网文高频场景）
const SCENE_RULES = [
  { scene: '边塞战争', re: /(边塞|战争|沙场|铁马|金戈|征战|烽火|胡笳|塞外|楼兰|匈奴|将军|铁衣|胡尘|戍边|战马|千军|百战|鼓角|单于|关山|出塞|大漠|孤城|狼烟|弓箭|长枪|甲胄|黄沙)/ },
  { scene: '豪放壮志', re: /(豪放|壮志|凌云|沧海|长风|破浪|青云|鲲鹏|鸿鹄|英雄|丈夫|千秋|万里|风云|山河|天下|功名|封侯|壮心|直挂|豪情|慷慨|雄心|九天|扶摇|霸业)/ },
  { scene: '朝堂权谋', re: /(朝堂|帝王|天子|长安|洛阳|宫阙|金殿|宰相|公卿|社稷|江山|兴亡|霸图|君王|大臣|谏|政|庙堂|王业|黎民|苍生|诏|御|紫禁|九重)/ },
  { scene: '江湖侠气', re: /(侠|剑|刀|江湖|游侠|吴钩|霜刃|十步|快意|恩仇|孤舟|天涯|浪迹|青衫|红尘|客栈|佩剑|仗剑|纵马|扁舟|快马)/ },
  { scene: '酒宴酬唱', re: /(宴饮|饮酒|美酒|金樽|浊酒|举杯|醉|杜康|青梅|斗酒|樽|壶|酌|狂歌|对酒|酒醒|劝君|一醉|千杯|买醉)/ },
  { scene: '月夜孤寂', re: /(月亮|明月|孤月|残月|月光|月影|中宵|夜半|更漏|寒灯|孤灯|独坐|清辉|玉盘|婵娟|星辰|银河|长夜|夜深|疏影|清冷)/ },
  { scene: '离别送行', re: /(送别|离别|别离|折柳|阳关|长亭|故人|知己|天涯|分手|临歧|挥手|驿路|孤帆|行舟|相送|惜别|断肠|远行)/ },
  { scene: '思乡怀远', re: /(思乡|故乡|故园|乡愁|客愁|异乡|归期|望乡|天涯|游子|征人|家书|乡音|羁旅|漂泊|归心|思归|断肠人)/ },
  { scene: '山水田园', re: /(山水|田园|青山|绿水|烟雨|孤舟|渔翁|白云|松风|竹林|幽谷|清泉|飞瀑|远山|江雪|夕阳|斜阳|沧浪|茅屋|柴门|南山)/ },
  { scene: '咏史怀古', re: /(咏史|怀古|兴亡|遗迹|古今|赤壁|三国|秦汉|长安|金陵|六朝|青史|兴废|霸业|英雄|尘土|旧时|千古|往事|废墟|故国)/ },
  { scene: '禅意道心', re: /(禅|道|佛|空山|无为|逍遥|长生|仙|羽化|浮生|尘世|悟|因果|云游|太虚|问道|蓬莱|昆仑|丹砂|清净|本心|无常)/ },
  { scene: '生死悲凉', re: /(悼亡|悲愤|生死|白骨|荒冢|泪|断肠|凄凉|萧瑟|沧桑|哀|痛|悲风|残阳|黄泉|幽冥|零落|悲歌|穷途|落魄|英雄末路)/ },
  { scene: '相思情爱', re: /(爱情|相思|红豆|鸳鸯|佳人|红颜|倾城|同心|白头|执手|思君|多情|离恨|缠绵|画眉|深情|柔情|比翼|连理|情深)/ },
  { scene: '春景花鸟', re: /(写春|春风|春雨|桃花|杏花|梨花|柳絮|莺|燕|芳草|花开|春色|清明|红杏|海棠|春水|东风|杜鹃)/ },
  { scene: '夏雨荷风', re: /(写夏|荷花|莲|蝉|蛙声|骤雨|暴雨|雷|雷电|惊雷|暑|清凉|绿荫|竹影|夏夜|萤火|芰荷)/ },
  { scene: '秋风落叶', re: /(写秋|秋风|秋雨|落叶|梧桐|菊花|重阳|雁|鸿雁|霜|红叶|枫|西风|萧瑟|秋月|秋色|芦花|悲秋)/ },
  { scene: '冬雪寒夜', re: /(写雪|冬|飞雪|大雪|寒雪|风雪|梅花|寒梅|冰|霜雪|朔风|严寒|炭|围炉|雪夜|白雪|孤舟蓑笠)/ },
  { scene: '哲理警世', re: /(哲理|励志|劝学|格言|警世|人心|世态|君子|圣贤|仁义|修身|读书|光阴|岁月|惜时|忍|慎|知行|天命|大道|因果)/ },
];

export function extractScenes(text, existingTags = []) {
  const hay = `${existingTags.join(' ')} ${text || ''}`;
  const hits = [];
  for (const r of SCENE_RULES) {
    if (r.re.test(hay)) hits.push(r.scene);
  }
  return hits;
}

// 清理正文里的异文括号注释（如 "(倾耳听 一作：侧耳听)"、"(古来 一作：自古；惟 通：唯)"），让引用干净无噪音
function cleanPoemContent(raw) {
  return String(raw || '')
    .replace(/[（(][^（）()]{0,60}(?:一作|通|异文|又作|亦作)[^（）()]{0,60}[）)]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function normTitle(t) {
  return String(t || '').replace(/[《》\s·•・/].*$/, '').replace(/[（(].*[）)]/g, '').trim() || String(t || '').trim();
}

function readNdjson(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const raw = fs.readFileSync(filePath, 'utf8');
  const out = [];
  for (const line of raw.split(/\r?\n/)) {
    const s = line.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s)); } catch {}
  }
  return out;
}

function readJson(filePath) {
  if (!fs.existsSync(filePath)) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

// 1. 解析诗人库（用于反查名句朝代 + 作者查询 API）
const authorsMap = new Map();
const writerDir = path.join(RAW_GW, 'writer');
if (fs.existsSync(writerDir)) {
  for (const f of fs.readdirSync(writerDir).filter(x => x.endsWith('.json')).sort()) {
    for (const row of readNdjson(path.join(writerDir, f))) {
      const name = String(row.name || '').trim();
      if (!name) continue;
      const intro = String(row.simpleIntro || '').trim();
      // 从简介开头提取朝代线索
      let dynGuess = '';
      const m = /(先秦|春秋|战国|秦朝|秦代|西汉|东汉|两汉|汉代|三国|曹魏|西晋|东晋|魏晋|南北朝|南朝|北朝|隋代|隋朝|初唐|盛唐|中唐|晚唐|唐代|唐朝|五代|南唐|北宋|南宋|宋代|宋朝|金代|金朝|元代|元朝|明代|明朝|清代|清朝|近代|现代)/.exec(intro.slice(0, 80));
      if (m) dynGuess = m[1];
      const { dynasty, order } = normalizeDynasty(dynGuess);
      authorsMap.set(name, {
        name,
        dynasty,
        dynastyOrder: order,
        bio: intro.slice(0, 260),
      });
    }
  }
}

// 2. 合并全量古诗文
const poems = [];
const seenKey = new Set();
const poemLookupByAuthorTitle = new Map(); // author|title -> { dynasty, dynastyOrder, tags }
const authorDynastyVotes = new Map();       // author -> Map(dynasty -> count)

function voteAuthorDynasty(author, dynasty) {
  if (!author || !dynasty || dynasty === '未知' || author === '佚名') return;
  if (!authorDynastyVotes.has(author)) authorDynastyVotes.set(author, new Map());
  const m = authorDynastyVotes.get(author);
  m.set(dynasty, (m.get(dynasty) || 0) + 1);
}

function addPoem(entry) {
  const title = String(entry.title || '').trim();
  const author = String(entry.author || '佚名').trim() || '佚名';
  const content = cleanPoemContent(entry.content || '');
  if (!title || !content || content.length < 8) return;
  const dedupKey = `${author}|${normTitle(title)}|${content.slice(0, 16)}`;
  if (seenKey.has(dedupKey)) return;
  seenKey.add(dedupKey);

  const { dynasty, order } = normalizeDynasty(entry.dynasty);
  const tags = [...new Set((entry.tags || []).map(x => String(x || '').trim()).filter(Boolean))];
  const scenes = extractScenes(`${title} ${content}`, tags);
  const rec = {
    id: `p_${poems.length + 1}`,
    title,
    author,
    dynasty,
    dynastyOrder: order,
    content,
    tags,
    scenes,
    source: entry.source || 'gushiwen',
    ...(entry.translation ? { translation: String(entry.translation).trim().slice(0, 400) } : {}),
  };
  poems.push(rec);
  voteAuthorDynasty(author, dynasty);
  const lk = `${author}|${normTitle(title)}`;
  if (!poemLookupByAuthorTitle.has(lk)) {
    poemLookupByAuthorTitle.set(lk, { dynasty, dynastyOrder: order, tags, scenes });
  }
}

// 2a. gushiwen 10,000 首精选古诗文
const guwenDir = path.join(RAW_GW, 'guwen');
if (fs.existsSync(guwenDir)) {
  for (const f of fs.readdirSync(guwenDir).filter(x => x.endsWith('.json')).sort()) {
    for (const row of readNdjson(path.join(guwenDir, f))) {
      addPoem({
        title: row.title,
        author: row.writer,
        dynasty: row.dynasty,
        content: row.content,
        tags: Array.isArray(row.type) ? row.type : [],
        translation: row.translation,
        source: 'gushiwen',
      });
    }
  }
}

// 2b. chinese-poetry 经典合集补充
function ingestChinesePoetry() {
  // 诗经
  const shijing = readJson(path.join(RAW_CP, 'shijing.json'));
  if (Array.isArray(shijing)) {
    for (const p of shijing) {
      addPoem({
        title: p.title,
        author: '佚名',
        dynasty: '先秦',
        content: (p.content || []).join('\n'),
        tags: ['诗经', p.chapter, p.section].filter(Boolean),
        source: 'chinese-poetry/shijing',
      });
    }
  }
  // 楚辞
  const chuci = readJson(path.join(RAW_CP, 'chuci.json'));
  if (Array.isArray(chuci)) {
    for (const p of chuci) {
      addPoem({
        title: p.title,
        author: p.author || '屈原',
        dynasty: '先秦',
        content: (p.content || []).join('\n'),
        tags: ['楚辞', p.section].filter(Boolean),
        source: 'chinese-poetry/chuci',
      });
    }
  }
  // 曹操诗集
  const caocao = readJson(path.join(RAW_CP, 'caocao.json'));
  if (Array.isArray(caocao)) {
    for (const p of caocao) {
      addPoem({
        title: p.title,
        author: '曹操',
        dynasty: '魏晋',
        content: (p.paragraphs || []).join('\n'),
        tags: ['曹操诗集', '乐府', '建安风骨'],
        source: 'chinese-poetry/caocao',
      });
    }
  }
  // 水墨唐诗
  const shuimo = readJson(path.join(RAW_CP, 'shuimotangshi.json'));
  if (Array.isArray(shuimo)) {
    for (const p of shuimo) {
      addPoem({
        title: p.title,
        author: p.author,
        dynasty: '唐',
        content: (p.paragraphs || []).join('\n'),
        tags: ['唐诗', '水墨唐诗'],
        translation: p.prologue,
        source: 'chinese-poetry/shuimotangshi',
      });
    }
  }
  // 唐诗三百首（蒙学简体版）
  const ts300 = readJson(path.join(RAW_CP, 'tangshi300.json'));
  if (ts300 && Array.isArray(ts300.content)) {
    for (const grp of ts300.content) {
      for (const p of (grp.content || [])) {
        addPoem({
          title: p.chapter || p.subchapter,
          author: p.author,
          dynasty: '唐',
          content: (p.paragraphs || []).join('\n'),
          tags: ['唐诗三百首', grp.type].filter(Boolean),
          source: 'chinese-poetry/tangshi300',
        });
      }
    }
  }
  // 宋词三百首
  const sc300 = readJson(path.join(RAW_CP, 'songci300.json'));
  if (Array.isArray(sc300)) {
    for (const p of sc300) {
      addPoem({
        title: p.rhythmic,
        author: p.author,
        dynasty: '宋',
        content: (p.paragraphs || []).join('\n'),
        tags: ['宋词三百首', ...(p.tags || [])],
        source: 'chinese-poetry/songci300',
      });
    }
  }
  // 元曲
  const yuanqu = readJson(path.join(RAW_CP, 'yuanqu.json'));
  if (Array.isArray(yuanqu)) {
    for (const p of yuanqu) {
      addPoem({
        title: p.title,
        author: p.author,
        dynasty: '元',
        content: (p.paragraphs || []).join('\n'),
        tags: ['元曲'],
        source: 'chinese-poetry/yuanqu',
      });
    }
  }
  // 纳兰性德
  const nalan = readJson(path.join(RAW_CP, 'nalan.json'));
  if (Array.isArray(nalan)) {
    for (const p of nalan) {
      addPoem({
        title: p.title,
        author: p.author || '纳兰性德',
        dynasty: '清',
        content: (p.para || p.paragraphs || []).join('\n'),
        tags: ['纳兰词', '清词'],
        source: 'chinese-poetry/nalan',
      });
    }
  }
  // 论语
  const lunyu = readJson(path.join(RAW_CP, 'lunyu.json'));
  if (Array.isArray(lunyu)) {
    for (const p of lunyu) {
      addPoem({
        title: `论语·${p.chapter}`,
        author: '孔子及弟子',
        dynasty: '先秦',
        content: (p.paragraphs || []).join('\n'),
        tags: ['论语', '哲理', '先秦诸子'],
        source: 'chinese-poetry/lunyu',
      });
    }
  }
  // 增广贤文
  const zgxw = readJson(path.join(RAW_CP, 'zengguangxianwen.json'));
  if (zgxw && Array.isArray(zgxw.content)) {
    for (const grp of zgxw.content) {
      addPoem({
        title: `增广贤文·${grp.chapter || '卷'}`,
        author: '佚名',
        dynasty: '明',
        content: (grp.paragraphs || []).join('\n'),
        tags: ['增广贤文', '哲理', '警世'],
        source: 'chinese-poetry/zengguangxianwen',
      });
    }
  }
  // 幽梦影
  const ymy = readJson(path.join(RAW_CP, 'youmengying.json'));
  if (Array.isArray(ymy)) {
    const chunks = [];
    for (let i = 0; i < ymy.length; i += 10) {
      chunks.push(ymy.slice(i, i + 10).map(x => x.content).filter(Boolean).join('\n'));
    }
    chunks.forEach((c, i) => addPoem({
      title: `幽梦影·选段${i + 1}`,
      author: '张潮',
      dynasty: '清',
      content: c,
      tags: ['幽梦影', '哲理', '山水'],
      source: 'chinese-poetry/youmengying',
    }));
  }
}
ingestChinesePoetry();

// 用 guwen 投票结果补强 authorsMap 里的未知朝代
for (const [author, voteMap] of authorDynastyVotes.entries()) {
  let bestDyn = '未知';
  let bestCnt = 0;
  for (const [d, c] of voteMap.entries()) {
    if (c > bestCnt) { bestDyn = d; bestCnt = c; }
  }
  const { dynasty, order } = normalizeDynasty(bestDyn);
  const prev = authorsMap.get(author);
  if (!prev) {
    authorsMap.set(author, { name: author, dynasty, dynastyOrder: order, bio: '' });
  } else if (prev.dynastyOrder === 99 && order < 99) {
    prev.dynasty = dynasty;
    prev.dynastyOrder = order;
  }
}

// 3. 解析 10,000 条精选名句（sentence1-10000.json）+ 补强先秦/秦汉/三国经典名句
const mingju = [];
const seenLine = new Set();

function resolveMetaForMingju(author, title) {
  const lk = `${author}|${normTitle(title)}`;
  const hit = poemLookupByAuthorTitle.get(lk);
  if (hit) return hit;
  if (/诗经|楚辞|离骚|九歌|越人歌|论语|孟子|庄子|老子|道德经|荀子|韩非子|左传|战国策|礼记|周易|易经|孙子兵法|易水歌/.test(title)) {
    return { dynasty: '先秦', dynastyOrder: 1, tags: ['经典'], scenes: [] };
  }
  if (/史记|汉书|古诗十九首|乐府|垓下歌|大风歌|长歌行|陌上桑|孔雀东南飞|出师表|诫子书/.test(title)) {
    const isSg = /出师表|诫子书/.test(title);
    return { dynasty: isSg ? '魏晋' : '两汉', dynastyOrder: isSg ? 4 : 3, tags: ['经典'], scenes: [] };
  }
  const aInfo = authorsMap.get(author);
  if (aInfo && aInfo.dynastyOrder < 99) {
    return { dynasty: aInfo.dynasty, dynastyOrder: aInfo.dynastyOrder, tags: [], scenes: [] };
  }
  return { dynasty: '未知', dynastyOrder: 99, tags: [], scenes: [] };
}

function addMingju(line, author, title, rank, extraTags = []) {
  const clean = String(line || '').trim();
  if (!clean || clean.length < 4 || seenLine.has(clean)) return;
  seenLine.add(clean);
  const meta = resolveMetaForMingju(author, title);
  const tags = [...new Set([...(meta.tags || []), ...extraTags])];
  const scenes = [...new Set([...extractScenes(`${clean} ${title}`, tags), ...(meta.scenes || []).slice(0, 3)])];
  mingju.push({
    line: clean,
    author: author || '佚名',
    title: title || '',
    dynasty: meta.dynasty,
    dynastyOrder: meta.dynastyOrder,
    tags,
    scenes,
    rank,
  });
}

// 3a. gushiwen 10,000 名句（原始顺序即经典热度排序）
const sentFile = path.join(RAW_GW, 'sentence', 'sentence1-10000.json');
if (fs.existsSync(sentFile)) {
  const rows = readNdjson(sentFile);
  rows.forEach((row, idx) => {
    const line = String(row.name || '').trim();
    const from = String(row.from || '').trim();
    const m = /^([^《]+)?《([^》]+)》/.exec(from);
    const author = m ? (m[1] || '佚名').trim() : '佚名';
    const title = m ? m[2].trim() : from;
    addMingju(line, author, title, idx + 1);
  });
}

// 3b. 先秦 / 秦汉 / 三国 精选增补（确保写秦汉/三国历史小说时弹药极其充沛、零穿越风险）
const ANCIENT_SEED_MINGJU = [
  ['岂曰无衣？与子同袍。王于兴师，修我戈矛。', '佚名', '诗经·秦风·无衣', ['边塞战争', '豪放壮志', '诗经']],
  ['风萧萧兮易水寒，壮士一去兮不复还！', '荆轲', '易水歌', ['生死悲凉', '江湖侠气', '豪放壮志']],
  ['大风起兮云飞扬，威加海内兮归故乡，安得猛士兮守四方！', '刘邦', '大风歌', ['豪放壮志', '朝堂权谋', '酒宴酬唱']],
  ['力拔山兮气盖世，时不利兮骓不逝。', '项羽', '垓下歌', ['生死悲凉', '边塞战争', '豪放壮志']],
  ['路漫漫其修远兮，吾将上下而求索。', '屈原', '离骚', ['豪放壮志', '哲理警世', '楚辞']],
  ['亦余心之所善兮，虽九死其犹未悔。', '屈原', '离骚', ['豪放壮志', '生死悲凉', '楚辞']],
  ['诚既勇兮又以武，终刚强兮不可凌。身既死兮神以灵，魂魄毅兮为鬼雄。', '屈原', '九歌·国殇', ['边塞战争', '生死悲凉', '楚辞']],
  ['老骥伏枥，志在千里；烈士暮年，壮心不已。', '曹操', '龟虽寿', ['豪放壮志', '哲理警世', '曹操诗集']],
  ['对酒当歌，人生几何！譬如朝露，去日苦多。', '曹操', '短歌行', ['酒宴酬唱', '豪放壮志', '曹操诗集']],
  ['周公吐哺，天下归心。', '曹操', '短歌行', ['朝堂权谋', '豪放壮志', '曹操诗集']],
  ['日月之行，若出其中；星汉灿烂，若出其里。', '曹操', '观沧海', ['豪放壮志', '山水田园', '曹操诗集']],
  ['白骨露于野，千里无鸡鸣。生民百遗一，念之断人肠。', '曹操', '蒿里行', ['生死悲凉', '边塞战争', '曹操诗集']],
  ['捐躯赴国难，视死忽如归。', '曹植', '白马篇', ['边塞战争', '豪放壮志']],
  ['非淡泊无以明志，非宁静无以致远。', '诸葛亮', '诫子书', ['哲理警世', '朝堂权谋']],
  ['鞠躬尽瘁，死而后已。', '诸葛亮', '后出师表', ['朝堂权谋', '生死悲凉']],
  ['昔我往矣，杨柳依依。今我来思，雨雪霏霏。', '佚名', '诗经·小雅·采薇', ['离别送行', '冬雪寒夜', '边塞战争', '诗经']],
  ['执子之手，与子偕老。', '佚名', '诗经·邶风·击鼓', ['相思情爱', '边塞战争', '诗经']],
  ['知我者，谓我心忧；不知我者，谓我何求。', '佚名', '诗经·王风·黍离', ['生死悲凉', '月夜孤寂', '诗经']],
  ['他山之石，可以攻玉。', '佚名', '诗经·小雅·鹤鸣', ['哲理警世', '朝堂权谋', '诗经']],
  ['高山仰止，景行行止。', '佚名', '诗经·小雅·车舝', ['哲理警世', '诗经']],
  ['如临深渊，如履薄冰。', '佚名', '诗经·小雅·小旻', ['朝堂权谋', '哲理警世', '诗经']],
  ['少壮不努力，老大徒伤悲。', '佚名', '长歌行', ['哲理警世', '两汉']],
  ['胡马依北风，越鸟巢南枝。', '佚名', '古诗十九首·行行重行行', ['思乡怀远', '离别送行']],
  ['生年不满百，常怀千岁忧。昼短苦夜长，何不秉烛游！', '佚名', '古诗十九首·生年不满百', ['酒宴酬唱', '月夜孤寂', '哲理警世']],
];
ANCIENT_SEED_MINGJU.forEach(([line, author, title, extra], i) => {
  addMingju(line, author, title, i + 1, extra);
});

// 4. 写入统一索引文件
fs.mkdirSync(IDX_DIR, { recursive: true });
fs.writeFileSync(
  path.join(IDX_DIR, 'poems.jsonl'),
  poems.map(p => JSON.stringify(p)).join('\n') + '\n',
  'utf8',
);
fs.writeFileSync(
  path.join(IDX_DIR, 'mingju.json'),
  JSON.stringify(mingju),
  'utf8',
);
const authorsArr = [...authorsMap.values()].sort((a, b) => a.dynastyOrder - b.dynastyOrder || a.name.localeCompare(b.name, 'zh'));
fs.writeFileSync(
  path.join(IDX_DIR, 'authors.json'),
  JSON.stringify(authorsArr),
  'utf8',
);

// 统计分布
const byDynasty = {};
for (const p of poems) byDynasty[p.dynasty] = (byDynasty[p.dynasty] || 0) + 1;
const mingjuByDynasty = {};
for (const m of mingju) mingjuByDynasty[m.dynasty] = (mingjuByDynasty[m.dynasty] || 0) + 1;
const byScene = {};
for (const m of mingju) {
  for (const s of m.scenes) byScene[s] = (byScene[s] || 0) + 1;
}

const manifest = {
  builtAt: new Date().toISOString(),
  libraryDir: LIB_DIR,
  counts: {
    poems: poems.length,
    mingju: mingju.length,
    authors: authorsArr.length,
  },
  poemsByDynasty: byDynasty,
  mingjuByDynasty,
  mingjuByScene: byScene,
  sources: [
    'https://github.com/aopao/chinese-gushiwen',
    'https://github.com/chinese-poetry/chinese-poetry',
  ],
};
fs.writeFileSync(path.join(IDX_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');

console.log('✅ 本机古诗词索引构建完成：');
console.log(JSON.stringify(manifest, null, 2));
