// 番茄发布编排：把 Novel Studio 已写章节，按【全局章号】与番茄后台对齐，只发"番茄还没有的新章"
// （重写过的旧章用 edit 模式去番茄找到对应章覆盖）。底层发布/编辑流程在 src/fanqie.mjs（移植自番茄发布器）。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { publishBook, getFanqieMaxChapter, getFanqieChapterAudit, auditOnlineChapters, partitionReplaceChapters, getFanqieVolumes, createFanqieVolumes, renameFanqieVolume, numToCn, publishShortStoryOnFanqie, UnzooClient, validateSequentialChapters } from './fanqie.mjs';
export { validateSequentialChapters, auditOnlineChapters, partitionReplaceChapters };
import { setBookPublish, parseTotalWords } from './books.mjs';
import { loadBooks } from './store.mjs';
import { assertPlatform } from './platform.mjs';
import { scheduleThroughDate, coverDays, updateCadence } from './cadence.mjs';
import {
  getQidianMaxChapter, publishChapterToQidian, planQidianSchedule, formatQidianTitle,
  stopQidianPublish, isQidianStopping, clearQidianStop,
} from './qidian.mjs';

// —— 排期起始日 ——
function startOfDay(d) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function fmtYMD(d) { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }

// 统计同一番茄账号(profilePath)下，在指定日期(YYYY-MM-DD)已有排期的其他连载书数量。
// 番茄限制同一自然日最多更新约 6 本连载作品（超出报「更新连载模式作品数超出每日上限」）。
function countProfileBooksScheduledOn(profilePath, selfBookId, ymd) {
  if (!profilePath || !ymd) return 0;
  const normP = String(profilePath).replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
  let count = 0;
  try {
    for (const b of loadBooks()) {
      const p = b.publish || {};
      if (!p.bookId || String(p.bookId) === String(selfBookId || '')) continue;
      if (b.status === '已完本') continue;
      const bp = String(p.profilePath || '').replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
      if (bp !== normP) continue;
      const through = String(p.scheduledThrough || '').slice(0, 10);
      if (through && through >= ymd) count++;
    }
  } catch {}
  return count;
}

// 规则：读番茄最新章日期(latestDateStr)，晚于今天→以它为起点；今天或更早→从今天起。
// 用户手动设了更晚的日期(manualStr)则尊重其更晚者。返回 Date(当天0点)。
function computeScheduleStart(latestDateStr, manualStr) {
  const today = startOfDay(new Date());
  let floor = today;
  if (latestDateStr) {
    const d = new Date(String(latestDateStr).replace(' ', 'T'));
    if (!isNaN(d.getTime()) && startOfDay(d).getTime() > today.getTime()) floor = startOfDay(d);
  }
  let start = floor;
  if (manualStr) {
    const m = new Date(String(manualStr).replace(' ', 'T'));
    if (!isNaN(m.getTime()) && startOfDay(m).getTime() > floor.getTime()) start = startOfDay(m);
  }
  return start;
}
// 是否需要走"预约排期"：每日限量 / 番茄已排到未来(需接续) / 用户手动指定了日期。返回 {scheduled, start, initialDailyCount, reason}。
// ⚠️ 2026-11-20 规则修正：不再按同账号下其他书的 scheduledThrough 将新书/续更书顺延 10~20 天！
//   ① 番茄的「更新连载模式作品数超出每日上限」限制的是同一自然日内执行发章操作的书本数，而不是未来某天有定时章到点的书本数；
//   ② 已有未来排期的书无缝接续其 latestDateStr；无未来排期的新书/续更书直接从今天起排，彻底杜绝新书断档 20 天。
function resolveSchedule(pc, latestDateStr, latestDateCount = 0) {
  const today = startOfDay(new Date());
  const latestFuture = !!latestDateStr && (() => { const d = new Date(String(latestDateStr).replace(' ', 'T')); return !isNaN(d.getTime()) && startOfDay(d).getTime() > today.getTime(); })();
  const isDaily = pc.chaptersPerDay && pc.chaptersPerDay !== 'max';
  if (!isDaily && !latestFuture && !pc.scheduledStartDate) return { scheduled: false, start: '', initialDailyCount: 0, reason: 'immediate' };
  const start = computeScheduleStart(latestDateStr, pc.scheduledStartDate);
  let initialDailyCount = 0;
  let reason = latestFuture ? `接续番茄已排期到 ${latestDateStr}` : (pc.scheduledStartDate ? '按设置' : '从今天起');
  const limit = isDaily ? (parseInt(pc.chaptersPerDay, 10) || 0) : 0;
  if (latestFuture && limit > 0 && latestDateCount > 0) {
    const latestDay = startOfDay(new Date(String(latestDateStr).replace(' ', 'T')));
    if (start.getTime() === latestDay.getTime()) {
      if (latestDateCount >= limit) {
        start.setDate(start.getDate() + 1);
        reason = `接续番茄已排期（${String(latestDateStr).slice(0, 10)} 已排满 ${latestDateCount} 章，顺延至次日）`;
      } else {
        initialDailyCount = latestDateCount;
        reason = `接续番茄已排期到 ${latestDateStr}（当日已排 ${latestDateCount}/${limit} 章）`;
      }
    }
  }
  return { scheduled: true, start: fmtYMD(start), initialDailyCount, reason };
}

// 图书卷目录名 → 番茄新建卷用的卷名。"卷14" → "第十四卷"；"卷14_少年游" → "第十四卷：少年游"。
function volDisplayName(vol) {
  const m = String(vol).match(/卷\s*0*(\d+)(?:[_\-．.、:：]\s*(.+))?$/);
  if (!m) return String(vol);
  const num = parseInt(m[1], 10);
  const sub = (m[2] || '').trim();
  return `第${numToCn(num)}卷` + (sub ? `：${sub}` : '');
}

// 从书的 outlines/ 里取某卷的【卷名/副标题】。番茄要求分卷有名字，而作者常只把卷目录命名为"卷03"（无副标题），
// 真正的卷名往往写在大纲文件名里（如 outlines/卷03静海旧火分章大纲.md → "静海旧火"）或大纲 H1 标题里。
// 返回副标题字符串（无则 ''）。
export function outlineVolSubtitle(book, volNum) {
  if (!book?.dir || !volNum) return '';
  const odir = path.join(book.dir, 'outlines');
  let files = [];
  try { files = fs.readdirSync(odir).filter(f => /\.md$/i.test(f)); } catch { return ''; }
  const pad = String(volNum).padStart(2, '0');
  // 找文件名以 卷NN / 卷N 开头的那个大纲
  const hit = files.find(f => new RegExp(`^卷\\s*0*${volNum}(?!\\d)`).test(f));
  if (!hit) return '';
  // ① 从文件名抽：卷03静海旧火分章大纲.md → 去掉"卷03"前缀与"(分章)?大纲"后缀 → "静海旧火"
  let sub = hit.replace(/\.md$/i, '')
    .replace(new RegExp(`^卷\\s*0*${volNum}\\s*`), '')
    .replace(/[_\-．.、:：]\s*/, '')
    .replace(/(分章)?大纲$/, '')
    .trim();
  sub = cleanVolSub(sub);
  if (sub) return sub.slice(0, 16);   // 番茄副标题 maxlength 16
  // ② 文件名没有 → 读 H1：# 《书名》卷03 静海旧火 分章大纲 → "静海旧火"
  try {
    const first = fs.readFileSync(path.join(odir, hit), 'utf8').split(/\r?\n/)[0] || '';
    const m = first.match(new RegExp(`卷\\s*0*${volNum}\\s+(.+?)\\s*(分章)?大纲`));
    const t = cleanVolSub(m && m[1]);
    if (t) return t.slice(0, 16);
  } catch {}
  return '';
}

// 卷名清洗：去书名号、去"分章/大纲/细纲"字样；只剩这些字眼的不算卷名。
// 实测踩过两次：H1「# 卷01 分章大纲」被惰性匹配成卷名"分章"（大乾/修仙/岛国卷1都顶着它），
// 文件名「卷01《摇篮里的神明》分章大纲.md」抽出来带着《》，上番茄成了"第一卷：《摇篮里的神明》"。
export function cleanVolSub(s) {
  const t = String(s || '').replace(/[《》「」"“”]/g, '').replace(/(分章|章节)?(大纲|细纲)$/, '').replace(/分章$/, '').trim();
  return /^(分章|章节|大纲|细纲|分卷|本卷)*$/.test(t) ? '' : t;
}

// 从 novel_bible.md 取某卷卷名。立项常把卷名写在 bible 的"节奏与格局承诺"里，格式如
// "卷01《煤山夺命》：…" 或 "卷01：煤山夺命"。这是卷名最常落的地方（比大纲文件名更常有）。
export function bibleVolSubtitle(book, volNum) {
  if (!book?.dir || !volNum) return '';
  let bible = ''; try { bible = fs.readFileSync(path.join(book.dir, 'novel_bible.md'), 'utf8'); } catch { return ''; }
  const cn = numToCn(volNum);   // 卷号中文形（4→四），兼容"第四卷：xxx"这种中文数字写法
  // 覆盖常见几种卷名写法：卷01《xxx》 / 第一卷《xxx》 / 卷01：xxx / 第四卷：xxx / ### 第N卷：xxx
  // 冒号写法最容易抓到正文：立项常写「卷01：从「傀儡御门」→「坐进帅案」」——那是本卷弧线，不是卷名。
  // 所以冒号后必须是【一个完整的短名】：不含「」→、，且紧跟标点/行尾（被截在半句里的不算）。
  // 卷号后允许带章节范围「卷01（001–120）：」，名字允许 markdown 加粗「**天上十一根杆**」。
  const range = `(?:\\s*[（(][^）)\\n]{0,20}[）)])?`;
  const name = `\\**([^\\n，,。；：:#「」『』→、*]{2,16})\\**(?=\\s*(?:$|[\\n，,。；;：:（(]))`;
  const pats = [
    `卷\\s*0*${volNum}(?!\\d)\\s*《([^》]{1,16})》`,
    `第\\s*(?:${volNum}|${cn})\\s*卷\\s*《([^》]{1,16})》`,
    `卷\\s*0*${volNum}(?!\\d)${range}\\s*[:：]\\s*${name}`,
    `第\\s*(?:${volNum}|${cn})\\s*卷${range}\\s*[:：]\\s*${name}`,
  ];
  for (const p of pats) {
    const re = new RegExp(p, 'gm');
    for (const m of bible.matchAll(re)) { const t = cleanVolSub(m[1]); if (t) return t.slice(0, 16); }
  }
  return '';
}

// 给某本地卷目录名生成【番茄用的完整卷名】：卷名来源优先级 = 目录名副标题 → 大纲文件名 → bible。
// 都没有则退回"第N卷"（会在建卷时被安全拦下并提示起名，不再默默卡住）。
function volDisplayNameForBook(book, vol) {
  const base = volDisplayName(vol);                 // "第三卷" 或 "第三卷：xxx"
  if (base.includes('：')) return base;             // 目录名已带副标题
  const num = bookVolNum(vol);
  const sub = outlineVolSubtitle(book, num) || bibleVolSubtitle(book, num);   // 大纲文件名 → bible
  return sub ? `${base}：${sub}` : base;
}

// 把图书的卷(chapters/卷NN 目录名)按出现顺序去重 → [vol…]。
function orderedBookVolumes(allChapters) {
  const seen = new Set(), out = [];
  for (const c of allChapters) { if (c.vol && !seen.has(c.vol)) { seen.add(c.vol); out.push(c.vol); } }
  return out;
}

// 中文/阿拉伯数字 → 整数（1~99，够卷号用）。无法解析返回 null。
function cnNum(s) {
  if (s == null) return null;
  s = String(s).trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const d = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    const tens = a === '' ? 1 : d[a];
    const units = b === '' ? 0 : d[b];
    if (tens == null || units == null) return null;
    return tens * 10 + units;
  }
  return s.length === 1 && d[s] != null ? d[s] : null;
}
// 图书卷目录名 "卷01"/"卷01_常山雪" → 卷号 1
export function bookVolNum(vol) { const m = String(vol).match(/卷\s*0*(\d+)/) || String(vol).match(/0*(\d+)/); return m ? parseInt(m[1], 10) : null; }
// 番茄卷名 "第十三卷：九州雷震"/"第1卷" → 卷号
function fanqieVolNum(name) { const m = String(name).match(/第\s*([0-9一二三四五六七八九十两]+)\s*卷/); return m ? cnNum(m[1]) : null; }

// 番茄卷名与本地卷名的对账。
//
// 两件事促成它（2026-09-23）：
//  ① 番茄建书时会自动生成一个「第一卷：默认」，而建卷逻辑【只补缺的卷、不动已存在的卷】
//     （建卷不可逆，这条谨慎是对的），于是卷1 永远"不缺"，那个占位名就一直留着——
//     实测《岳飞：跟我讲规矩》发完 8 章，番茄上仍叫「第一卷：默认」。
//  ② 光治占位名不够。作者要的是【和本地比对】：本地卷名才是这本书的准绳
//     （目录名 → 大纲文件名 → bible 卷名清单，与建卷取名同一条优先级），
//     番茄上跟它不一样就该扶正，不管那边现在叫什么。
//
// 纪律：
//  · 只在【本地确实有卷名】时才动手。本地没有名字，绝不把番茄那边清空。
//  · 改名是可逆的（不像建卷），所以允许自动做；但每改一条都在日志里写明
//    "番茄叫X → 本地叫Y → 已改"，作者看得见、也改得回去。
//  · 任何一卷改名失败都不阻断发章——卷名是体面问题，章发不出去才是事故。
export const PLACEHOLDER_VOL = /^(默认|默认卷|未命名|新建卷|正文)$/;

// 「第十三卷：九州雷震」→「九州雷震」；「第1卷」→ ''
export function fanqieVolSub(name) {
  const m = String(name || '').match(/第\s*[0-9一二三四五六七八九十两]+\s*卷\s*[：:]\s*(.+)$/);
  return m ? m[1].trim() : '';
}

async function syncVolNamesFromLocal(book, vm, pc, onLog) {
  if (!vm?.ok || !vm.map) return { checked: 0, renamed: 0 };
  let checked = 0, renamed = 0;
  for (const [localVol, fqName] of Object.entries(vm.map)) {
    const num = bookVolNum(localVol);
    if (num == null) continue;
    checked++;
    const fqSub = fanqieVolSub(fqName);                       // 番茄现在叫什么
    const want = volDisplayNameForBook(book, localVol);       // 本地这一卷该叫什么
    const wantSub = want.includes('：') ? want.split('：').pop().trim() : '';
    if (!wantSub) continue;                                   // 本地没名字 → 不动番茄，更不清空
    if (wantSub === fqSub) continue;                          // 已经一致
    const why = !fqSub ? '番茄那卷没有副标题'
      : PLACEHOLDER_VOL.test(fqSub) ? `番茄还挂着建书时的占位名「${fqSub}」`
      : `番茄叫「${fqSub}」，与本地不一致`;
    onLog({ level: 'act', msg: `第${num}卷：${why} → 按本地改成「${wantSub}」` });
    try {
      const r = await renameFanqieVolume({
        profilePath: pc.profilePath, bookId: pc.bookId,
        num, oldName: fqName, newName: wantSub, onLog,
      });
      if (r?.ok) {
        renamed++;
        const nextName = r.after || want;
        vm.map[localVol] = nextName;
        if (Array.isArray(vm.fanqieVolumes)) {
          vm.fanqieVolumes = vm.fanqieVolumes.map(v => v === fqName ? nextName : v);
        }
        onLog({ level: 'info', msg: `✅ 第${num}卷已更名为「${wantSub}」` });
      }
      else onLog({ level: 'warn', msg: `第${num}卷改名没成功：${r?.error || '未知'}（不影响发章）` });
    } catch (e) {
      onLog({ level: 'warn', msg: `第${num}卷改名异常：${e.message || e}（不影响发章）` });
    }
  }
  if (checked && !renamed) onLog({ level: 'info', msg: `卷名对账：${checked} 卷，与本地一致，无需改动` });
  return { checked, renamed };
}

// 建立 图书卷 → 番茄卷名 的映射（【按卷号】匹配，不靠顺序——番茄卷下拉是倒序且用中文数字）。
// 预检番茄是否已有对应卷。返回 { ok, map:{图书vol:番茄卷名}, missing:[图书vol…], fanqieVolumes, single } 或 { ok:false, error }。
async function buildVolumeMap(book, allChapters, pc, onLog) {
  const bookVols = orderedBookVolumes(allChapters);
  const fv = await getFanqieVolumes({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
  if (!fv.ok) return { ok: false, error: fv.error || '读取番茄卷列表失败', pageInvalid: fv.pageInvalid };
  // 番茄卷号 → 卷名
  const byNum = new Map();
  for (const name of fv.volumes) { const n = fanqieVolNum(name); if (n != null && !byNum.has(n)) byNum.set(n, name); }
  const map = {}, missing = [];
  for (const v of bookVols) {
    const n = bookVolNum(v);
    if (n != null && byNum.has(n)) map[v] = byNum.get(n);
    else missing.push(v);
  }
  return { ok: true, single: false, map, missing, fanqieVolumes: fv.volumes };
}

// 清洗章节正文为「番茄纯文本」：去 HTML 标签(<p>/<br>等)、去开头重复的标题行、规整段落。
// 有的书正文存成 `标题\n<p>　　段落</p><p>…</p>` 格式，直接发会把标签当文字发出去（已踩坑）。
// 同时兼容【全角尖括号】＜p＞（番茄会把 < 转成全角防注入，本地若有也要清）。
export function cleanChapterText(raw, title) {
  // 先把全角尖括号 ＜＞ 归一成半角，统一处理
  let s = String(raw || '').replace(/＜/g, '<').replace(/＞/g, '>');
  if (/<\s*p[\s>\/]/i.test(s) || /<\s*br/i.test(s)) {
    // 提取每个 <p>…</p> 的文本作为一段；没有 <p> 包裹的(如开头标题行)自然丢弃
    const paras = [...s.matchAll(/<\s*p[^>]*>([\s\S]*?)<\s*\/\s*p\s*>/gi)]
      .map(m => m[1].replace(/<\s*br\s*\/?\s*>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim())
      .filter(Boolean);
    if (paras.length) s = paras.join('\n');
    else s = s.replace(/<[^>]+>/g, '');   // 兜底：没匹配到 <p> 就直接剥标签
  }
  // 去掉残留标签 + Markdown 星号/代码围栏/章尾套壳 + 开头与标题完全相同的首行
  s = s.replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/^\s*```[a-zA-Z0-9_-]*\s*$/gm, '')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/^\s*([-_]{3,}|—{3,}|─{3,}|={3,}|[*＊]{3,})\s*$/gm, '')
    .replace(/^\s*[（(【［\-—]*\s*(本章完|全章完|本集完|未完待续)\s*[）)】］\-—。！!]*\s*$/gm, '')
    .replace(/[（(【［]\s*(本章完|全章完|本集完|未完待续)\s*[）)】］]\s*$/g, '')
    .replace(/[*＊]+/g, '')
    .replace(/`([^`\n]+)`/g, '$1').replace(/`/g, '');
  const lines = s.split(/\r?\n/);
  const t = String(title || '').replace(/^第\d+章\s*/, '').trim();
  if (t && lines.length && lines[0].trim() === t) lines.shift();
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

// 读 book.dir/chapters/ 的全局编号正文章节 → [{num,title,content,vol}]，按 num 升序。可选 fromNum 起。
// —— 已发布内容指纹：判断"这一章跟线上那版是不是同一个东西" ——
//
// 病根：原来用 mtime > lastPublishAt 判定"这章被重写过，要同步覆盖线上"。但 mtime 太脆——
// deslop 排版矫正、git checkout、文件移动、甚至只是重存一次，都会让 mtime 变新而内容一个字没改。
// 实证：《重生94》001–010 从没重写过，却因 deslop 跑过而在一次发布里被整批 edit 覆盖上线
// （线上 6–9 章的发布时间因此变成了矫正当晚）。每次 edit 都是一次线上写操作，白吃审核风险。
// 改法：存正文内容的 hash，只有 hash 变了才算真重写。
function contentHash(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex').slice(0, 16);
}

// 指纹存在书目录 .studio/published-hashes.json（跟书走，不污染全局 books.json）。
// 结构：{ "11": "a1b2…", "12": "…" }
function hashStorePath(book) { return path.join(book.dir, '.studio', 'published-hashes.json'); }

export function loadPublishedHashes(book) {
  try { return JSON.parse(fs.readFileSync(hashStorePath(book), 'utf8')) || {}; } catch { return {}; }
}

export function savePublishedHashes(book, map) {
  try {
    fs.mkdirSync(path.dirname(hashStorePath(book)), { recursive: true });
    fs.writeFileSync(hashStorePath(book), JSON.stringify(map, null, 0), 'utf8');
  } catch {}
}

// 一次同步能覆盖多少章已发布内容的上限（超过就要作者点头）。默认 3；per-book 可在发布弹窗里改。
// 预览与真发都走这个函数——两边各写一份数字迟早会漂，UI 就会出现"看着能发、点了被拦"。
export function rewriteSyncLimitOf(pc) {
  const n = Number((pc || {}).rewriteSyncLimit);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

// 挑出"真被重写过"的已发布章：有基线指纹且对不上的才算。
// 【没有基线的一律不算重写】——老书第一次跑到这段时指纹库是空的，若把"缺基线"当成"变了"，
// 会把整本已发布的书重发一遍。宁可漏一次同步，也不能误覆盖线上。
function pickRewritten(all, fanqieMax, hashes) {
  const out = [];
  for (const c of all) {
    if (c.num > fanqieMax) continue;
    const base = hashes[String(c.num)];
    if (!base) continue;
    if (base !== c.hash) out.push(c);
  }
  return out;
}

// 挑出"未记账章"：番茄已有这个章号(num≤fanqieMax)，但指纹库里没有它的基线——即【本工具从没发过/编辑过它】。
//
// 病根（《重生美利坚》实证）：番茄上是一本更早的书(73章)，本地新书换绑了同一个 bookId。
// 于是本地第 22–39 章两条路都进不去——num≤73 不算新章、没基线又被 pickRewritten 跳过——
// 预览只显示"无新章可发"，作者看到的现象是"这本书突然不能编辑同步了"，还查不出为什么。
// 这里把这批章单独挑出来：预览【永远】把它们摆出来讲清楚，是否覆盖则由 syncUnbased 显式决定。
// 【默认必须是关】——老书第一次跑到这里时整段已发章都没有基线，默认打开会把整本书重发一遍。
// 真要覆盖时仍然走 rewriteSyncLimit 那道量的闸，超量照样要作者点头。
function pickUnbased(all, fanqieMax, hashes) {
  return all.filter(c => c.num <= fanqieMax && !hashes[String(c.num)]);
}

export function loadPublishChapters(book, { fromNum = 1 } = {}) {
  const cdir = path.join(book.dir, 'chapters');
  const out = [];
  let vols = [];
  try { vols = fs.readdirSync(cdir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
  for (const v of vols) {
    let files = [];
    try { files = fs.readdirSync(path.join(cdir, v)).filter(f => /^\d+/.test(f) && /\.txt$/i.test(f) && !/^_/.test(f)); } catch {}
    for (const f of files) {
      const m = f.match(/^(\d+)[_\-]?(.*)\.txt$/i);
      if (!m) continue;
      const num = parseInt(m[1], 10);
      if (num < fromNum) continue;
      const name = (m[2] || '').trim();
      let content = '', mtime = 0;
      const fp = path.join(cdir, v, f);
      try { content = fs.readFileSync(fp, 'utf8'); } catch {}
      try { mtime = fs.statSync(fp).mtimeMs; } catch {}
      const title = `第${num}章 ${name}`;
      const cleaned = cleanChapterText(content, title);
      out.push({ num, title, content: cleaned, vol: v, mtime, hash: contentHash(cleaned) });
    }
  }
  out.sort((a, b) => a.num - b.num);
  return out;
}

// 预览：番茄到第几章、本地到第几章、将发哪些（只读，不发）。
export async function previewPublish(book, { onLog = () => {} } = {}) {
  assertPlatform(book, 'fanqie');
  const pc = book.publish || {};
  if (!pc.profilePath) throw new Error('未配置番茄账号(Unzoo profilePath)');
  if (!pc.bookId) throw new Error('未配置番茄 bookId');
  const fm = await getFanqieMaxChapter({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
  if (fm.pageInvalid || fm.error) {
    return { ok: false, blocked: true, reason: fm.error || '番茄页面无效', fanqieMax: null, localMax: loadPublishChapters(book).length, newCount: 0 };
  }
  const fqRead = Number.isFinite(Number(fm.maxChapter)) ? Number(fm.maxChapter) : 0;   // 防 "NaN" 脏值毒化 floor
  // 🛡️高水位保护：番茄不可能比"我们已经发到的最高章"更少。多卷书若最新卷的【待发布/定时】章
  // 没被章节表读到(排期章渲染方式不同/被审核状态过滤)，实时读会回退到上一卷的已发布最大号→偏低→
  // 会把已排期章当新章重复发布。用 publishedMax 兜底，取二者较大者作为真正的"番茄已到"。
  const floor = pc.publishedMax || 0;
  const fanqieMax = Math.max(fqRead, floor);
  const floored = floor > fqRead;
  if (floored) onLog({ level: 'warn', msg: `⚠️ 番茄实时只读到第 ${fqRead} 章，但记录显示已发到第 ${floor} 章(疑似最新卷的待发布章未读到)——按第 ${floor} 章兜底，避免重复发布` });
  const all = loadPublishChapters(book);
  // 🛡️兜底：这本以前发布过(lastPublishAt>0)，番茄却读到 0 章 → 几乎必是读取异常/页面没加载完，
  // 绝不从第1章把已发章重发 → 阻断并提示重试。
  if (fanqieMax === 0 && (pc.lastPublishAt || 0) > 0) {
    return { ok: false, blocked: true, reason: '该书之前发布过，这次却读到番茄 0 章——疑似页面未加载完/读取异常，已中止以防从第1章重复发布，请重试', fanqieMax: 0, localMax: all.length ? all[all.length - 1].num : 0, newCount: 0 };
  }
  const localMax = all.length ? all[all.length - 1].num : 0;
  const newCh = all.filter(c => c.num > fanqieMax);
  // 🛡️ 全量完整性与顺序预检：
  //   1) 校验本地 1..localMax 是否存在缺失章节（不能有遗漏）；
  //   2) 实时审计番茄全卷 1..fanqieMax 是否存在线上缺失/重号/乱序；
  //   3) 校验待发新章严格从 fanqieMax + 1 起连续递增、无重号、无断号、分卷不倒退。
  let onlineAudit = null;
  if (fanqieMax > 0) {
    const a = await getFanqieChapterAudit({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
    if (a && a.fetched) onlineAudit = a;
  }
  const localMissing = [];
  if (all.length > 0) {
    const localSet = new Set(all.map(c => c.num));
    for (let n = 1; n <= localMax; n++) {
      if (!localSet.has(n)) localMissing.push(n);
    }
  }
  if (onlineAudit && !onlineAudit.ok) {
    onLog({ level: 'error', msg: `⛔ 线上章节完整性/顺序校验告警：${onlineAudit.summary}` });
  }
  if (localMissing.length > 0) {
    onLog({ level: 'warn', msg: `⚠️ 本地 1–${localMax} 缺少 ${localMissing.length} 章（第 ${localMissing.slice(0, 12).join('、')}${localMissing.length > 12 ? '…' : ''} 章）` });
  }
  if (newCh.length > 0) {
    const seq = validateSequentialChapters(newCh, {
      onlineMax: fanqieMax,
      checkVolumeOrder: !!pc.matchVolumes,
      volNumFn: (c) => bookVolNum(c.vol),
      onlineAudit,
    });
    if (!seq.ok) {
      onLog({ level: 'error', msg: `⛔ 顺序校验未通过：${seq.reason}` });
      return {
        ok: false, blocked: true, orderBlocked: true, reason: seq.reason, orderError: seq,
        onlineAudit, localMissing,
        fanqieMax, fanqieRead: fqRead, floored, localMax,
        newCount: newCh.length, from: newCh[0]?.num || null, to: newCh[newCh.length - 1]?.num || null,
      };
    }
  } else if (onlineAudit && !onlineAudit.ok) {
    return {
      ok: false, blocked: true, orderBlocked: true, reason: `线上已有章节存在遗漏或乱序：${onlineAudit.summary}`,
      onlineAudit, localMissing,
      fanqieMax, fanqieRead: fqRead, floored, localMax, newCount: 0,
    };
  }
  // 重写章：番茄已有(num≤fanqieMax)但本地正文在上次发布之后被改动 → 需 edit 同步
  const lastAt = pc.lastPublishAt || 0;
  const hashes = loadPublishedHashes(book);
  const rewritten = pickRewritten(all, fanqieMax, hashes);   // 按内容指纹判定，不看 mtime
  // 未记账章【无论开没开 syncUnbased 都要报】——它们正是"两条路都进不去"的那批，
  // 预览不摆出来，界面就只剩一句"无新章可发"，作者无从知道自己的正文根本同步不上去。
  const unbased = pickUnbased(all, fanqieMax, hashes);
  // 多卷预览：matchVolumes 开时给出 图书卷→番茄卷 映射；本批新章涉及的缺卷会【自动新建】
  let volumes = null;
  if (pc.matchVolumes) {
    const vm = await buildVolumeMap(book, all, pc, onLog);
    if (!vm.ok) volumes = { error: vm.error };
    else if (vm.single) volumes = { single: true };
    else {
      const neededVols = [...new Set(newCh.map(c => c.vol))];
      const willCreate = vm.missing.filter(v => neededVols.includes(v)).map(v => volDisplayName(v));
      const totalWords = parseTotalWords(book?.standards?.totalWords);
      const localVolCount = new Set(all.map(c => c.vol)).size || 1;
      const avgPerVol = all.length / localVolCount;
      const shortStoryWarn = (totalWords > 0 && totalWords <= 150000) || (willCreate.length > 0 && avgPerVol < 4);
      if (shortStoryWarn) {
        onLog({ level: 'warn', msg: `⚠️ 短篇/少章分卷提示：本书体量较小（均每卷 ${avgPerVol.toFixed(1)} 章），开启「按图书分卷建卷」会在番茄新建不可删除的分卷；短篇建议关闭此项（直接单卷顺发）` });
      }
      volumes = { map: vm.map, missing: vm.missing, willCreate, fanqieVolumes: vm.fanqieVolumes, shortStoryWarn };
    }
  }
  const sched = resolveSchedule(pc, fm.latestDate, fm.latestDateCount || 0);
  // 断更账：同一批稿子，一次倒完只买 1 天保护，按 N 章/天铺开买 ceil(章数/N) 天。
  // 七天红线是番茄停推荐的门槛，所以这笔账要在【按下发布之前】摆出来，不能事后复盘。
  const cover = coverDays(newCh.length, pc.chaptersPerDay);
  const cadence = updateCadence(book, { maxChapter: localMax });
  if (newCh.length >= 4 && (!pc.chaptersPerDay || pc.chaptersPerDay === 'max')) {
    onLog({ level: 'warn', msg: `⚠️ 这 ${newCh.length} 章会一次倒完，只买 1 天不断更保护；设 chaptersPerDay=2 可铺成 ${coverDays(newCh.length, 2)} 天` });
  }
  return {
    ok: true, fanqieMax, fanqieRead: fqRead, floored, approx: !!fm.approx, localMax,
    onlineAudit, localMissing,
    cadence, coverDays: cover,
    newCount: newCh.length, from: newCh[0]?.num || null, to: newCh[newCh.length - 1]?.num || null,
    titles: newCh.slice(0, 5).map(c => c.title),
    rewrittenCount: rewritten.length, rewrittenNums: rewritten.map(c => c.num),
    unbasedCount: unbased.length, unbasedNums: unbased.map(c => c.num),
    syncRewrites: !!pc.syncRewrites, syncUnbased: !!pc.syncUnbased, rewriteSyncLimit: rewriteSyncLimitOf(pc),
    matchVolumes: !!pc.matchVolumes, volumes,
    fanqieLatestDate: fm.latestDate || '', scheduleStart: sched.start, scheduled: sched.scheduled, scheduleReason: sched.reason,
  };
}

// 重发修正：把番茄上【已存在】的 from..to 章，用本地(已清洗)正文【编辑替换】。修"发错内容"用。
// limit>0 时只改前 N 章（先试1章再全改）。
// dates：可选 { 章号: 'YYYY-MM-DD' }——编辑时顺带把这些已排期章改到指定发布日（修排期断档用）。
export async function republishRange(book, { from, to, limit = 0, dates = null, dateOnly = false, intervalSeconds = 0, onLog = () => {} } = {}) {
  const pc = book.publish || {};
  if (!pc.profilePath) throw new Error('未配置番茄账号(Unzoo profilePath)');
  if (!pc.bookId) throw new Error('未配置番茄 bookId');
  // ⚡ 列表页直接改定时时间（POST /api/author/article/modify_timer/v0/）：不进编辑器、不占每日5本连载作品更新名额、不耗修改字数额度
  // 🛡️ 2026-12-02 加固：按移动方向自动选升序/降序避免先挤爆目标日字数上限、每次请求节流 160ms 防 -100、并校验最终章序严格递增
  if (dateOnly && dates) {
    onLog({ level: 'act', msg: `⚡ 列表页直接修改番茄第 ${from}–${to} 章定时时间（含节流防限频与章序校验）…` });
    const client = new UnzooClient(pc.profilePath, onLog);
    await client.ensureTabId();
    const key = '__ns_mod_timer_' + Date.now();
    await client.evaluate(`(function(){
      window[${JSON.stringify(key)}] = "PENDING";
      function sleep(ms){ return new Promise(r => setTimeout(r, ms)); }
      function postForm(url, body) {
        return new Promise((resolve) => {
          var xhr = new XMLHttpRequest();
          xhr.open("POST", url, true);
          xhr.timeout = 8000;
          xhr.setRequestHeader("Accept", "application/json, text/plain, */*");
          xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");
          xhr.onload = function(){ try { resolve(JSON.parse(xhr.responseText)); } catch(e){ resolve({ code: -1 }); } };
          xhr.onerror = xhr.ontimeout = function(){ resolve({ code: -2 }); };
          xhr.send(body);
        });
      }
      async function fetchPending(api, cm, bid) {
        var vj = await fetch(api + "/volume/volume_list/v1?" + cm + "&book_id=" + bid, {credentials:"include"}).then(r=>r.json());
        var vols = (vj && vj.data && (vj.data.volume_list || vj.data.list || vj.data.volumes)) || [];
        var items = [];
        if (vols.length > 0) {
          var lists = await Promise.all(vols.map(v => fetch(api + "/chapter/chapter_list/v1?" + cm + "&book_id=" + bid + "&volume_id=" + v.volume_id + "&page_index=0&page_count=100&status=0", {credentials:"include"}).then(r=>r.json()).then(cj=>(cj&&cj.data&&cj.data.item_list)||[])));
          lists.forEach(l => items.push(...l));
        }
        if (items.length === 0) {
          var cj0 = await fetch(api + "/chapter/chapter_list/v1?" + cm + "&book_id=" + bid + "&page_index=0&page_count=100&status=0", {credentials:"include"}).then(r=>r.json());
          items = (cj0 && cj0.data && cj0.data.item_list) || [];
        }
        return items.filter(c => c.display_status === 10).map(c => {
          var num = parseInt(String(c.title).replace(/^[^0-9]+/, ""), 10) || 0;
          return { ...c, num: num };
        });
      }
      async function run() {
        var api = "https://fanqienovel.com/api/author";
        var cm = "aid=2503&app_name=muye_novel";
        var bid = ${JSON.stringify(String(pc.bookId))};
        var dateMap = ${JSON.stringify(dates)};
        var allItems = await fetchPending(api, cm, bid);
        var items = allItems.filter(c => c.num >= ${Number(from)} && c.num <= ${Number(to)} && dateMap[c.num]);
        var hhmm = ${JSON.stringify(String(pc.scheduledTime || '08:00').slice(0, 5))};
        var firstTarget = items.length ? Math.floor(Date.parse(String(dateMap[items[0].num]).slice(0, 10) + "T" + hhmm + ":00+08:00") / 1000) : 0;
        var movingEarlier = items.length > 0 && firstTarget < Number(items[0].timer_time || 0);
        // 往前拉用升序（先腾出早日配额），往后推用降序（先腾出晚日配额）
        items.sort((a, b) => movingEarlier ? (a.num - b.num) : (b.num - a.num));
        var ok = 0, rejected = [];
        for (var c of items) {
          var ymd = String(dateMap[c.num]).slice(0, 10);
          var targetTs = Math.floor(Date.parse(ymd + "T" + hhmm + ":00+08:00") / 1000);
          if (targetTs <= Math.floor(Date.now() / 1000) + 1800) {
            targetTs = Math.floor((Date.now() + 2400 * 1000) / 1000);
          }
          if (Number(c.timer_time) === targetTs) { ok++; continue; }
          await sleep(160);
          var body = cm + "&book_id=" + bid + "&item_id=" + c.item_id + "&timer_type=1&timer_time=" + targetTs + "&preview_type=2&preview_content=%5B%5D";
          var r = await postForm("/api/author/article/modify_timer/v0/?" + cm, body);
          if (r && r.code === 0) ok++;
          else rejected.push({ num: c.num, reason: (r && r.message) || ("code=" + (r && r.code)) });
        }
        // 改期后校验全部待发章序是否严格单调递增
        var after = (await fetchPending(api, cm, bid)).sort((a, b) => a.num - b.num);
        var ordered = true;
        for (var k = 1; k < after.length; k++) {
          if (Number(after[k].timer_time) < Number(after[k - 1].timer_time)) { ordered = false; break; }
        }
        window[${JSON.stringify(key)}] = JSON.stringify({ attempted: items.length, published: ok, rejected, ordered });
      }
      run().catch(e => { window[${JSON.stringify(key)}] = JSON.stringify({ error: e.message }); });
    })()`);
    for (let i = 0; i < 180; i++) {
      await client.sleep(500);
      const raw = await client.evaluate(`window[${JSON.stringify(key)}]`);
      if (raw && raw !== 'PENDING') {
        const res = JSON.parse(raw);
        if (res.error) return { ok: false, published: 0, error: res.error };
        onLog({ level: res.ordered === false ? 'warn' : 'info', msg: `✅ 列表页改期完成：成功 ${res.published}/${res.attempted} 章（章序校验：${res.ordered === false ? '⚠️存在乱序需修复' : '严格递增'}）` });
        return { ok: res.rejected.length === 0 && res.ordered !== false, attempted: res.attempted, published: res.published, rejected: res.rejected, ordered: res.ordered, status: 'completed' };
      }
    }
    return { ok: false, published: 0, error: '列表页改期超时' };
  }
  const fullRangeChs = loadPublishChapters(book).filter(c => c.num >= from && c.num <= to);
  if (!fullRangeChs.length) { onLog({ level: 'info', msg: `第 ${from}-${to} 章本地为空，无可重发` }); return { ok: true, edited: 0 }; }
  // 🛡️ 替换前严格校验本地 from..to 区间完整无遗漏、严格升序无重号
  const rangeSeq = validateSequentialChapters(fullRangeChs, {
    expectedFrom: from,
    expectedTo: to,
    requireContiguous: true,
  });
  if (!rangeSeq.ok) {
    onLog({ level: 'error', msg: `⛔ 替换前本地完整性校验未通过：${rangeSeq.reason}` });
    return { ok: false, blocked: true, orderBlocked: true, reason: rangeSeq.reason, orderError: rangeSeq, edited: 0, filledMissing: [] };
  }
  let chs = fullRangeChs
    .map(c => ({ ...c, mode: 'edit', ...(dates && dates[c.num] ? { scheduleDate: dates[c.num] } : {}), ...(dateOnly ? { dateOnly: true } : {}) }));
  if (limit > 0) chs = chs.slice(0, limit);
  onLog({ level: 'act', msg: `编辑替换番茄第 ${chs[0].num}–${chs[chs.length - 1].num} 章（共 ${chs.length} 章，发现线上丢失章节将直接补发而非跳过）…` });
  // 番茄章节管理页一次只显示一个卷。不带卷信息就只会在第1卷里找，多卷书第2卷起的章永远找不到
  // → 连续3次 notFound → 编辑模式直接停。故这里先读番茄卷列表并给每章标好所属卷名。
  let fanqieVolumes = [];
  try {
    const vm = await buildVolumeMap(book, loadPublishChapters(book), pc, onLog);
    if (vm.ok && !vm.single && Array.isArray(vm.fanqieVolumes) && vm.fanqieVolumes.length > 1) {
      fanqieVolumes = vm.fanqieVolumes;
      for (const c of chs) c.volumeText = vm.map[c.vol] || '';
      onLog({ level: 'info', msg: `番茄共 ${fanqieVolumes.length} 卷，替换/补发时按章所属卷自动切卷` });
    }
  } catch (e) { onLog({ level: 'warn', msg: '读番茄卷列表失败（编辑将只在当前卷查找）：' + (e.message || e) }); }

  // 🛡️ 替换前实时盘点番茄线上章节：已存在的走编辑替换（附直达 item_id），丢失的直接拆出走补发，绝不跳过！
  let toEdit = chs;
  let toFill = [];
  let onlineMax = Number(pc.publishedMax || 0);
  let reorderNums = [];
  if (!dateOnly) {
    const audit = await getFanqieChapterAudit({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
    if (audit && audit.fetched) {
      onlineMax = Math.max(onlineMax, audit.maxNum || 0);
      const part = partitionReplaceChapters(chs, audit.itemMap, { onlineMax });
      toEdit = part.toEdit;
      toFill = part.toFill;
      reorderNums = part.reorderNums;
      if (toFill.length > 0) {
        onLog({ level: 'warn', msg: `🔧 替换检测：线上丢失 ${toFill.length} 章（第 ${part.missingNums.join('、')} 章），不再跳过，将在替换后直接补发！` });
        if (part.needsReorderWarning) {
          onLog({ level: 'warn', msg: `⚠️ 注意：补发的第 ${part.reorderNums.join('、')} 章号小于线上最大章号（第 ${onlineMax} 章），番茄新建章会落在目标卷末尾，上线后请及时调整排序！` });
        }
      }
    }
  }

  // useAI 必须带上：原来这里漏了它，编辑重发一律按「否」申报，书里设了「是」也不管用（2026-10-02 国术实证）
  const byNum = new Map(chs.map(c => [c.num, c]));
  const wrappedOnLog = (e) => {
    try {
      const m = String(e?.msg || '').match(/✅\s*第\s*(\d+)\s*章(?:编辑成功|缺失已直接补发成功)/);
      if (m) {
        const num = parseInt(m[1], 10);
        const ch = byNum.get(num);
        if (ch && ch.hash) {
          const hs = loadPublishedHashes(book);
          hs[String(num)] = ch.hash;
          savePublishedHashes(book, hs);
        }
      }
    } catch {}
    onLog(e);
  };
  const pacedInterval = Number(intervalSeconds) > 0 ? Number(intervalSeconds) : Math.max(Number(pc.intervalSeconds) || 3, chs.length > 1 ? 8 : 3);
  const config = {
    editMode: true,
    bookId: pc.bookId,
    intervalSeconds: pacedInterval,
    fanqieVolumes,
    matchVolumes: !!pc.matchVolumes,
    useAI: pc.useAI !== false,
    onlineMax,
    fillMissingOnReplace: !dateOnly,
  };
  let r = { ok: true, published: 0, rejected: [], skipped: [], filledMissing: [], status: 'completed', error: null };
  if (toEdit.length > 0) {
    r = await publishBook({ profilePath: pc.profilePath, bookId: pc.bookId, bookName: pc.bookName || book.title, chapters: toEdit, config, onLog: wrappedOnLog });
  }
  let fillRes = null;
  if (toFill.length > 0 && !r.stopped) {
    const fm = await getFanqieMaxChapter({ profilePath: pc.profilePath, bookId: pc.bookId, onLog }).catch(() => ({}));
    const sched = resolveSchedule(pc, fm?.latestDate || '', fm?.latestDateCount || 0);
    onLog({ level: 'act', msg: `🔧 直接补发替换区间内丢失的 ${toFill.length} 章：第 ${toFill.map(c => c.num).join('、')} 章…` });
    fillRes = await publishBook({
      profilePath: pc.profilePath,
      bookId: pc.bookId,
      bookName: pc.bookName || book.title,
      chapters: toFill,
      config: {
        chaptersPerDay: pc.chaptersPerDay || 'max',
        scheduleMode: !!sched.scheduled,
        scheduledStartDate: sched.start,
        initialDailyCount: sched.initialDailyCount || 0,
        scheduledTime: pc.scheduledTime || '',
        intervalSeconds: pacedInterval,
        matchVolumes: !!pc.matchVolumes,
        useAI: pc.useAI !== false,
        bookId: pc.bookId,
        fanqieVolumes,
        onlineMax,
        allowBackfill: true,
        allowStartGap: true,
        requireContiguous: false,
      },
      onLog: wrappedOnLog,
    });
  }
  // 手工重发/补发过的章要刷新指纹基线
  const filledOk = fillRes?.published || 0;
  const filledNums = [
    ...(r.filledMissing || []),
    ...toFill.slice(0, filledOk).map(c => c.num),
  ];
  if (r.ok || (r.published || 0) > 0 || filledOk > 0) {
    const hs = loadPublishedHashes(book);
    const rejected = new Set([
      ...(r.rejected || []).map(x => String(x.num)),
      ...(r.skipped || []).map(x => String(x)),
    ]);
    const processedEdit = r.ok ? toEdit.length : Math.min(toEdit.length, r.published || 0);
    for (const c of toEdit.slice(0, processedEdit)) {
      if (c && c.num && c.hash && !rejected.has(String(c.num))) hs[String(c.num)] = c.hash;
    }
    for (const c of toFill.slice(0, filledOk)) {
      if (c && c.num && c.hash) hs[String(c.num)] = c.hash;
    }
    savePublishedHashes(book, hs);
  }
  const overallOk = !!r.ok && (!fillRes || !!fillRes.ok);
  return {
    ok: overallOk,
    attempted: chs.length,
    ...r,
    published: (r.published || 0) + filledOk,
    edited: r.published || 0,
    filledMissing: filledNums,
    needsReorderWarning: reorderNums.length > 0 && filledNums.length > 0,
    reorderNums,
    error: r.error || fillRes?.error || null,
  };
}

// 真发：把番茄还没有的新章发到番茄（按 per-book 配置：账号/书/卷开关/每日数/预约）。limit 可只发前 N 章（首测用）。
export async function publishToFanqie(book, { limit = 0, confirmRewrites = false, onLog = () => {} } = {}) {
  assertPlatform(book, 'fanqie');
  const pc = book.publish || {};
  if (!pc.profilePath) throw new Error('未配置番茄账号(Unzoo profilePath)');
  if (!pc.bookId) throw new Error('未配置番茄 bookId');
  onLog({ level: 'act', msg: '读取番茄当前最大章号…' });
  const fm = await getFanqieMaxChapter({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
  if (fm.pageInvalid || fm.error) {
    onLog({ level: 'error', msg: `⛔ 已中止发布：无法确认番茄当前章号（${fm.error || '页面无效'}）。请确认该账号能正常打开番茄章节管理页后再发，避免重复发布。` });
    return { ok: false, blocked: true, reason: fm.error || '番茄页面无效', published: 0 };
  }
  const fqRead = Number.isFinite(Number(fm.maxChapter)) ? Number(fm.maxChapter) : 0;   // 防 "NaN" 脏值毒化 floor
  // 🛡️高水位保护(与 previewPublish 同)：番茄不可能比"我们已发到的最高章"更少。
  const floor = pc.publishedMax || 0;
  const fanqieMax = Math.max(fqRead, floor);
  if (floor > fqRead) onLog({ level: 'warn', msg: `⚠️ 番茄实时只读到第 ${fqRead} 章，但记录已发到第 ${floor} 章(疑似最新卷待发布章未读到)——按第 ${floor} 章兜底，从第 ${floor + 1} 章续发，避免重复` });
  const all = loadPublishChapters(book);
  // 🛡️兜底：以前发布过却读到番茄 0 章 → 疑似读取异常，绝不从第1章重发，直接中止提示重试。
  if (fanqieMax === 0 && (pc.lastPublishAt || 0) > 0) {
    onLog({ level: 'error', msg: '⛔ 已中止发布：该书之前发布过，这次却读到番茄 0 章（疑似页面未加载完/读取异常）。请重试，避免从第1章重复发布。' });
    return { ok: false, blocked: true, reason: '以前发布过却读到 0 章，已中止防重复发布，请重试', published: 0 };
  }
  onLog({ level: 'info', msg: `番茄已发到第 ${fanqieMax} 章${fm.approx ? '(近似)' : ''}` });
  let newCh = all.filter(c => c.num > fanqieMax).map(c => ({ ...c, mode: 'new' }));
  // 重写章同步(可选)：把上次发布后改动过的旧章，用 edit 模式找番茄对应章覆盖。
  const hashes = loadPublishedHashes(book);
  const rewritten = pc.syncRewrites ? pickRewritten(all, fanqieMax, hashes) : [];
  // 未记账章（番茄已有该章号、本工具没发过）：只有显式开了 syncUnbased 才动，理由见 pickUnbased。
  const unbased = pc.syncUnbased ? pickUnbased(all, fanqieMax, hashes) : [];
  // 两批都走 edit：pickRewritten 要"有基线"、pickUnbased 要"没基线"，天然不重叠，直接合并按章号排。
  let editCh = [...rewritten, ...unbased].sort((a, b) => a.num - b.num).map(c => ({ ...c, mode: 'edit' }));
  if (unbased.length) onLog({ level: 'info', msg: `补发未记账章：${unbased.length} 章（第 ${unbased.map(c => c.num).slice(0, 12).join('、')}${unbased.length > 12 ? '…' : ''} 章，番茄已有该章号但本工具没发过）` });
  // 🛡️覆盖已发布内容是不可逆的（读者已经在看），所以给一道量的闸：一次同步超过 rewriteSyncLimit 章
  // 就中止并把清单摆出来，等人点头。默认 3 章——正常的错字修订就一两章，一次要覆盖几十章
  // 说明是整段重写，那种事必须作者自己知情。传 confirmRewrites=true 放行。
  const rwLimit = rewriteSyncLimitOf(pc);
  if (editCh.length > rwLimit && !confirmRewrites) {
    const nums = editCh.map(c => c.num);
    onLog({ level: 'error', msg: `⛔ 已中止：本次要覆盖线上 ${editCh.length} 章已发布内容（第 ${nums.slice(0, 12).join('、')}${nums.length > 12 ? '…' : ''} 章）。`
      + `（其中重写章 ${rewritten.length} 个、未记账章 ${unbased.length} 个）`
      + `这会改掉读者已经看过的剧情。请在发布弹窗里重新「预览将发」，点发布时会弹二次确认；`
      + `或把「同步重写章」「补发未记账章」关掉只发新章，也可把「覆盖确认阈值」调大。` });
    return { ok: false, blocked: true, reason: `重写同步 ${editCh.length} 章超过上限 ${rwLimit}，需确认`, rewriteNums: nums, published: 0 };
  }
  if (limit > 0) { newCh = newCh.slice(0, limit); editCh = []; }   // 试发只走新章
  if (!newCh.length && !editCh.length) { onLog({ level: 'info', msg: '番茄已是最新，无新章/无重写章可发' }); return { ok: true, published: 0, fanqieMax }; }
  // 🛡️ 严格顺序与线上完整性硬闸：
  //   1) 实时审计线上 1..fanqieMax 是否有遗漏、重号或乱序（默认严禁带病盲发）；
  //   2) 发任何新章前必须校验紧接 fanqieMax + 1，连续无断号、无重号、分卷不倒退。
  let onlineAudit = null;
  if (fanqieMax > 0) {
    const a = await getFanqieChapterAudit({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
    if (a && a.fetched) onlineAudit = a;
  }
  if (newCh.length > 0) {
    const seq = validateSequentialChapters(newCh, {
      onlineMax: fanqieMax,
      checkVolumeOrder: !!pc.matchVolumes,
      volNumFn: (c) => bookVolNum(c.vol),
      onlineAudit,
    });
    if (!seq.ok) {
      onLog({ level: 'error', msg: `⛔ 顺序/完整性发布硬性拦截：${seq.reason}` });
      return { ok: false, blocked: true, orderBlocked: true, status: 'blocked', reason: seq.reason, orderError: seq, onlineAudit, published: 0 };
    }
  }
  // 番茄卷列表（按番茄展示顺序）——编辑模式靠它把「章所属卷名」换算成卷页序号去切卷。
  // 空数组=按单卷处理。matchVolumes 开时由 buildVolumeMap 顺带带回，不额外多跑一次页面。
  let fanqieVolumes = [];
  // 多卷映射(matchVolumes 开)：把每章按其图书卷映射到番茄对应卷名；番茄缺卷则【自动新建】(只建恰好缺的、绝不多建)
  if (pc.matchVolumes) {
    onLog({ level: 'act', msg: '读取番茄卷列表并按卷映射…' });
    let vm = await buildVolumeMap(book, all, pc, onLog);
    if (!vm.ok) {
      onLog({ level: 'error', msg: `⛔ 已中止：${vm.error}` });
      return { ok: false, blocked: true, reason: vm.error, published: 0 };
    }
    if (vm.single) {
      onLog({ level: 'info', msg: '番茄是单卷书，忽略分卷，直接追加发布' });
    } else {
      // 尝试自动新建【本批涉及且番茄缺】的卷（只建恰好缺的、绝不多建）。
      const neededVols = [...new Set([...editCh, ...newCh].map(c => c.vol))];
      // 缺卷里【没卷名】的（目录名/大纲/bible 都取不到副标题）→ 先用 AI 自动起名并写回 bible，
      // 免得番茄"分卷必须有名字"把整卷卡住（用户嫌不好可到卷管理手动改）。动态 import 避免与 volname 循环依赖。
      const nameless = vm.missing.filter(v => neededVols.includes(v) && !volDisplayNameForBook(book, v).includes('：'));
      if (nameless.length) {
        onLog({ level: 'act', msg: `缺卷没卷名，自动起名：${nameless.join('、')}` });
        try {
          const { generateVolumeName } = await import('./volname.mjs');
          const { loadConfig } = await import('./config.mjs');
          const cfg = loadConfig();
          for (const v of nameless) {
            const n = bookVolNum(v); if (n == null) continue;
            try { const gr = await generateVolumeName(book, n, { cfg, onLog }); if (!gr.ok) onLog({ level: 'warn', msg: `第${n}卷自动起名失败：${gr.error}` }); }
            catch (e) { onLog({ level: 'warn', msg: `第${n}卷起名异常：${e.message || e}` }); }
          }
        } catch (e) { onLog({ level: 'warn', msg: '自动起卷名模块加载失败：' + (e.message || e) }); }
      }
      const toCreate = vm.missing.filter(v => neededVols.includes(v))
        .map(v => ({ num: bookVolNum(v), name: volDisplayNameForBook(book, v) }))   // 卷名优先从大纲补/上面已自动生成，避免空副标题卡住
        .filter(x => x.num != null)
        .sort((a, b) => a.num - b.num);
      if (toCreate.length) {
        onLog({ level: 'act', msg: `番茄缺卷，尝试自动新建：${toCreate.map(x => x.name).join('、')}` });
        const cr = await createFanqieVolumes({ profilePath: pc.profilePath, bookId: pc.bookId, volumes: toCreate, onLog });
        if (cr.created && cr.created.length) onLog({ level: 'info', msg: `已新建卷：${cr.created.join('、')}` });
        // ⚠️建卷失败【不再整体中止】：能建的建了，建不出的（如卷目录无名→空副标题被番茄拒）下面按
        // "截断到已存在卷"处理——先把番茄已有卷的章发出去，缺卷的章暂缓，不让一个缺卷拖垮整批。
        if (!cr.ok) onLog({ level: 'warn', msg: `部分卷未能自动新建（${cr.error}）。番茄要求分卷有名字、卷不可删——本次先发"番茄已有卷"的章，缺卷的章暂缓。` });
        vm = await buildVolumeMap(book, all, pc, onLog);
        if (!vm.ok) { onLog({ level: 'error', msg: '⛔ 建卷后重读卷列表失败：' + vm.error }); return { ok: false, blocked: true, reason: vm.error, published: 0 }; }
      }
      // 建卷补完之后，拿本地卷名跟番茄对一遍账（见 syncVolNamesFromLocal）。
      // 放在这里而不是建卷之前：新建的卷本来就带着正确名字，要对的是番茄上原有的那些。
      try { await syncVolNamesFromLocal(book, vm, pc, onLog); } catch (e) { onLog({ level: 'warn', msg: '卷名对账跳过：' + (e.message || e) }); }

      // ⚠️按章号顺序截断：发到【第一个番茄仍缺卷】的章之前为止。番茄章号全局连续、卷按序排，
      // 缺卷之后的章必须等该卷建好才能发（否则乱序/发错卷）；已有卷的章照常发，缺卷的章暂缓（不阻断）。
      let deferReason = '';
      const trimToExisting = (list) => {
        const out = [];
        for (const c of list) {
          if (vm.map[c.vol]) out.push(c);
          else { deferReason = `番茄缺卷「${volDisplayName(c.vol)}」（本地卷目录无副标题、番茄要求分卷命名）→ 从第${c.num}章起暂缓。请在「📚番茄卷管理」手动建好该卷、或给本地卷目录加个名字（如“卷03_xxx”）后再续发。`; break; }
        }
        return out;
      };
      const newTrimmed = trimToExisting(newCh);   // editCh 是已发布旧章、卷必存在；主要截断 newCh
      const deferredCount = newCh.length - newTrimmed.length;
      newCh = newTrimmed;
      if (deferReason) onLog({ level: 'warn', msg: `⚠️ ${deferReason}（本次暂缓 ${deferredCount} 章）` });
      if (!newCh.length && !editCh.length) {
        onLog({ level: 'error', msg: '⛔ 最近要发的章都落在番茄缺的卷里，无可发章。请先建好该卷再发。' });
        return { ok: false, blocked: true, reason: deferReason || '番茄缺卷', published: 0 };
      }
      for (const c of [...editCh, ...newCh]) c.volumeText = vm.map[c.vol] || '';
      fanqieVolumes = Array.isArray(vm.fanqieVolumes) ? vm.fanqieVolumes : [];
      onLog({ level: 'info', msg: '卷映射：' + [...new Set([...editCh, ...newCh].map(c => c.vol))].map(v => `${v}→${vm.map[v]}`).join('，') });
    }
  }
  // matchVolumes 关时：仍需知道番茄有几卷，编辑模式跨卷查找、新建模式默认切到最新卷（避免发进第一卷：默认）。
  if (!fanqieVolumes.length) {
    try {
      const fv = await getFanqieVolumes({ profilePath: pc.profilePath, bookId: pc.bookId, onLog });
      if (fv.ok && fv.volumes.length > 1) {
        fanqieVolumes = fv.volumes;
        onLog({ level: 'info', msg: `番茄共 ${fv.volumes.length} 卷（最新卷：${fv.volumes[0]}）` });
      }
    } catch (e) { onLog({ level: 'warn', msg: '读番茄卷列表失败（编辑将只在当前卷查找）：' + (e.message || e) }); }
  }
  // 排期起始日：自动接续番茄已排期（晚于今天→用它；否则→今天；手动更晚者优先）
  const sched = resolveSchedule(pc, fm.latestDate, fm.latestDateCount || 0);
  if (sched.scheduled) onLog({ level: 'info', msg: `📅 排期起始日：${sched.start}（${sched.reason}）` });
  else onLog({ level: 'info', msg: '📅 立即发布（番茄无未来排期、未设每日限量）' });
  const baseConfig = {
    chaptersPerDay: pc.chaptersPerDay || 'max',
    scheduleMode: !!sched.scheduled,
    scheduledStartDate: sched.start,
    initialDailyCount: sched.initialDailyCount || 0,
    scheduledTime: pc.scheduledTime || '',
    intervalSeconds: pc.intervalSeconds || 3,
    matchVolumes: !!pc.matchVolumes,
    useAI: pc.useAI !== false,
    bookId: pc.bookId,
    fanqieVolumes,
    onlineMax: fanqieMax,
  };

  // ⚠️ publishBook 一次只能跑一种模式（内部按 mode 选 editLoop / publishLoop），【绝不能混批】。
  // 混批时新章会被拿去 editLoop 里"找番茄上已存在的章"，而新章在番茄根本不存在 →
  // 连续 notFound → 整批卡死、新章一章没发。
  // 🔥 铁律（2026-11-15《甦醒的利维坦》实证）：【必须先发新章(newCh)，再改旧章(editCh)】！
  //   ① 断更较久的已签约老书，番茄会把所有历史章节的编辑按钮锁成 disabled（报「当前章节不可修改，请联系责编」），
  //      必须先发/排期新章恢复连载更新状态，历史章节的编辑权限才会自动解锁！
  //   ② 番茄对单日提交总字数有上限（约 14~15 万字，约 42 章），先发新章能确保不断更排期绝对优先，
  //      不被大批量旧章覆盖挤占当日字数额度。
  const runs = [];
  let editRes = null, newRes = null;

  if (newCh.length) {
    onLog({ level: 'act', msg: `追加第 ${newCh[0].num}–${newCh[newCh.length - 1].num} 章新章（共 ${newCh.length} 章，优先发布以激活连载/解锁旧章编辑权限）…` });
    newRes = await publishBook({
      profilePath: pc.profilePath, bookId: pc.bookId, bookName: pc.bookName || book.title,
      chapters: newCh, config: baseConfig, onLog,
    });
    runs.push(newRes);
    // ⚡ 番茄编辑页弹窗无时间滚轮时默认落到 15:00，发布后自动用 modify_timer 校准到 scheduledTime（默认 08:00）
    if (baseConfig.scheduleMode && (newRes?.published || 0) > 0) {
      try {
        const hhmm = String(baseConfig.scheduledTime || '08:00').slice(0, 5);
        const client = new UnzooClient(pc.profilePath, onLog);
        await client.ensureTabId();
        const key = '__ns_fix_hhmm_' + Date.now();
        await client.evaluate(`(async function(){
          window[${JSON.stringify(key)}] = "PENDING";
          function postForm(url, body) {
            return new Promise((resolve) => {
              var xhr = new XMLHttpRequest();
              xhr.open("POST", url, true);
              xhr.timeout = 8000;
              xhr.setRequestHeader("Accept", "application/json, text/plain, */*");
              xhr.setRequestHeader("Content-Type", "application/x-www-form-urlencoded;charset=UTF-8");
              xhr.onload = function(){ try { resolve(JSON.parse(xhr.responseText)); } catch(e){ resolve({ code: -1 }); } };
              xhr.onerror = xhr.ontimeout = function(){ resolve({ code: -2 }); };
              xhr.send(body);
            });
          }
          try {
            var api = "https://fanqienovel.com/api/author";
            var cm = "aid=2503&app_name=muye_novel";
            var bid = ${JSON.stringify(String(pc.bookId))};
            var hhmm = ${JSON.stringify(hhmm)};
            var r = await fetch(api + "/chapter/chapter_list/v1?" + cm + "&book_id=" + bid + "&page_index=0&page_count=100&status=0", {credentials:"include"}).then(x=>x.json());
            var list = ((r && r.data && r.data.item_list) || []).filter(c => c.display_status === 10 && c.timer_time);
            var fixed = 0;
            for (var c of list) {
              var d = new Date(Number(c.timer_time) * 1000 + 8 * 3600 * 1000);
              var ymd = d.toISOString().slice(0, 10);
              var targetTs = Math.floor(Date.parse(ymd + "T" + hhmm + ":00+08:00") / 1000);
              if (targetTs <= Math.floor(Date.now() / 1000) + 1800) continue;
              if (Number(c.timer_time) === targetTs) continue;
              var body = cm + "&book_id=" + bid + "&item_id=" + c.item_id + "&timer_type=1&timer_time=" + targetTs + "&preview_type=2&preview_content=%5B%5D";
              var mr = await postForm("/api/author/article/modify_timer/v0/?" + cm, body);
              if (mr && mr.code === 0) fixed++;
            }
            window[${JSON.stringify(key)}] = JSON.stringify({ fixed });
          } catch (e) {
            window[${JSON.stringify(key)}] = JSON.stringify({ error: e.message });
          }
        })()`);
        for (let i = 0; i < 20; i++) {
          await client.sleep(300);
          const raw = await client.evaluate(`window[${JSON.stringify(key)}]`);
          if (raw && raw !== 'PENDING') {
            const jr = JSON.parse(raw);
            if (jr.fixed > 0) onLog({ level: 'info', msg: `⏰ 已将 ${jr.fixed} 章预约时间统一校准为早上 ${hhmm}` });
            break;
          }
        }
      } catch {}
    }
  }

  if (editCh.length) {
    // 替换同步若发现部分章在线上丢失，不再跳过，直接拆出补发
    let syncEditCh = editCh;
    let syncFillCh = [];
    if (onlineAudit && onlineAudit.fetched) {
      const part = partitionReplaceChapters(editCh, onlineAudit.itemMap, { onlineMax: fanqieMax });
      syncEditCh = part.toEdit;
      syncFillCh = part.toFill;
      if (syncFillCh.length > 0) {
        onLog({ level: 'warn', msg: `🔧 同步替换发现线上丢失 ${syncFillCh.length} 章（第 ${part.missingNums.join('、')} 章），不再跳过，将直接补发！` });
      }
    }
    if (syncEditCh.length) {
      onLog({ level: 'act', msg: `edit 覆盖 ${syncEditCh.length} 章（重写 ${rewritten.length}、未记账 ${unbased.length}）：第 ${syncEditCh.map(c => c.num).join('、')} 章` });
      const editByNum = new Map(syncEditCh.map(c => [c.num, c]));
      const editOnLog = (e) => {
        try {
          const m = String(e?.msg || '').match(/✅\s*第\s*(\d+)\s*章(?:编辑成功|缺失已直接补发成功)/);
          if (m) {
            const num = parseInt(m[1], 10);
            const ch = editByNum.get(num);
            if (ch && ch.hash) {
              const hs = loadPublishedHashes(book);
              hs[String(num)] = ch.hash;
              savePublishedHashes(book, hs);
            }
          }
        } catch {}
        onLog(e);
      };
      editRes = await publishBook({
        profilePath: pc.profilePath, bookId: pc.bookId, bookName: pc.bookName || book.title,
        chapters: syncEditCh, config: { ...baseConfig, editMode: true, fillMissingOnReplace: true }, onLog: editOnLog,
      });
      runs.push(editRes);
      if (!editRes.ok) {
        onLog({ level: 'warn', msg: `⚠️ edit 覆盖已完成 ${editRes.published || 0}/${syncEditCh.length} 章（${editRes.error || editRes.status}），已完成的指纹已实时保存，其余待次日额度恢复后续传` });
      }
    }
    if (syncFillCh.length > 0 && !editRes?.stopped) {
      onLog({ level: 'act', msg: `🔧 补发替换中发现的线上丢失章（共 ${syncFillCh.length} 章）：第 ${syncFillCh.map(c => c.num).join('、')} 章…` });
      const fillRes = await publishBook({
        profilePath: pc.profilePath, bookId: pc.bookId, bookName: pc.bookName || book.title,
        chapters: syncFillCh,
        config: { ...baseConfig, allowBackfill: true, allowStartGap: true, requireContiguous: false },
        onLog,
      });
      runs.push(fillRes);
      if ((fillRes?.published || 0) > 0) {
        const hs = loadPublishedHashes(book);
        for (const c of syncFillCh.slice(0, fillRes.published)) {
          if (c && c.num && c.hash) hs[String(c.num)] = c.hash;
        }
        savePublishedHashes(book, hs);
      }
    }
  }

  // 只把【真的发上去的那些章】计入记账/指纹（publishBook 的 published 是成功计数）
  const editedOk = editRes?.published || 0;
  const publishedOk = newRes?.published || 0;
  const doneChapters = [...editCh.slice(0, editedOk), ...newCh.slice(0, publishedOk)];
  const rejectedEdits = editRes?.rejected || [];
  if (rejectedEdits.length) {
    onLog({ level: 'warn', msg: `⚠️ ${rejectedEdits.length} 章编辑被番茄拒收、线上仍是旧稿：${rejectedEdits.map(x => `第${x.num}章（${x.reason}）`).join('、')}` });
  }
  const ok = runs.length > 0 && runs.every(x => !!x.ok);

  if (doneChapters.length) {
    try {
      // 单调不回退 + 防脏值：所有候选强制转数字、剔除 NaN/非有限值，取最大。
      // 血泪教训——曾有一路读到的 maxChapter 是字符串 "NaN"，"NaN"||0 仍是真值，
      // Math.max 出 NaN，JSON.stringify(NaN)=null → publishedMax 被写成 null，floor 保护失效、起始章号又选低。
      const cands = [fanqieMax, pc.publishedMax, newRes?.lastChapter?.num, ...newCh.slice(0, publishedOk).map(c => c.num)]
        .map(Number).filter(Number.isFinite);
      const newMax = cands.length ? Math.max(...cands) : 0;
      const patch = { lastPublishAt: Date.now() };
      if (Number.isFinite(newMax) && newMax > 0) patch.publishedMax = newMax;   // 只写正有限数；绝不写 null/NaN、绝不降
      // 排期尾日：这轮最后一章【读者能读到】的那天。断更闸靠它判断，没有它就只能看 lastPublishAt——
      // 而排期发布时那是"我们点发布的时刻"，能和读者可见日差出一星期，好好排的书会被误报成断更。
      // 只记新章（edit 是覆盖旧章，不产生新的可读日），且单调不回退。
      if (publishedOk > 0) {
        const through = scheduleThroughDate(sched.start || fmtYMD(new Date()), publishedOk, baseConfig.chaptersPerDay);
        if (through && through > (pc.scheduledThrough || '')) patch.scheduledThrough = through;
      }
      setBookPublish(book.slug, patch);
      // 指纹基线：把这次真正发上去的章记下来，作为下次"有没有被重写"的比对基准。
      // 只记发成功的那些，没发的不动——否则会把没发的章误标成"线上已是这版"。
      const hs = loadPublishedHashes(book);
      // 编辑时被番茄拒收或未找到跳过的章没改上去，不能记成已同步
      const rejectedNums = new Set([
        ...rejectedEdits.map(x => String(x.num)),
        ...(editRes?.skipped || []).map(x => String(x)),
      ]);
      for (const c of doneChapters) if (c && c.num && c.hash && !rejectedNums.has(String(c.num))) hs[String(c.num)] = c.hash;
      savePublishedHashes(book, hs);
    } catch {}
  }

  return {
    ok, fanqieMax,
    attempted: editCh.length + newCh.length,
    edited: editedOk, published: publishedOk,
    lastChapter: newRes?.lastChapter || editRes?.lastChapter || null,
    status: newRes?.status || editRes?.status || 'completed',
    stopped: !!(newRes?.stopped || editRes?.stopped),
    error: newRes?.error || editRes?.error || null,
  };
}

// ══════════════════════════════════════════════════════════════════
// 起点发布编排
//
// 与番茄那条线同构：先确认线上到第几章，再只发线上没有的。
// 上面番茄那条路踩过的两个坑，这里【必须同样防住】——它们不是番茄特有的，
// 是"读线上章号"这件事本身固有的风险：
//   🛡️高水位：线上读到的不可能比我们已发到的更少，读少了按记录兜底。
//   🛡️零章阻断：发过的书却读到 0 章，一定是读取异常，绝不从第 1 章重发。
// 另外起点是一章一提交（不像番茄有批量通道），所以逐章发、发一章记一章，
// 中途失败也不会把已发的那些漏记成"没发"。
// ══════════════════════════════════════════════════════════════════

// 读线上章号与起点完整状态（已发布/已定时/草稿箱）+ 两道防重发闸。
async function qidianOnlineMax(book, pc, onLog, { client = null } = {}) {
  const r = await getQidianMaxChapter({ profilePath: pc.profilePath, cbid: pc.bookId, client, onLog });
  if (!r.ok) return { ok: false, blocked: true, reason: r.error || '起点页面无效' };
  const read = Number.isFinite(Number(r.maxChapter)) ? Number(r.maxChapter) : 0;
  const floor = pc.publishedMax || 0;
  const onlineMax = Math.max(read, floor);
  if (floor > read) {
    onLog({ level: 'warn', msg: `⚠️ 起点实时只读到第 ${read} 章，记录显示已发/已定时到第 ${floor} 章——按第 ${floor} 章兜底，避免重复发布` });
  }
  if (onlineMax === 0 && (pc.lastPublishAt || 0) > 0) {
    return { ok: false, blocked: true, reason: '该书之前发布过，这次却读到起点 0 章——疑似页面未加载完/读取异常，已中止以防从第1章重复发布，请重试' };
  }
  return {
    ok: true,
    onlineMax,
    read,
    floored: floor > read,
    maxPublished: r.maxPublished || 0,
    maxScheduled: r.maxScheduled || 0,
    published: r.published || [],
    scheduled: r.scheduled || [],
    drafts: r.drafts || [],
    latestScheduleAt: r.latestScheduleAt || '',
    totalSubmittedWords: r.totalSubmittedWords || 0,
  };
}

// 预览：起点已发布/已定时/草稿箱现状 + 本地待发章 + 拟定定时排期表（只读，不碰线上）
export async function previewQidian(book, { onLog = () => {} } = {}) {
  assertPlatform(book, 'qidian');
  const pc = book.publish || {};
  if (!pc.profilePath) throw new Error('未配置起点账号(Unzoo profilePath)');
  if (!pc.bookId) throw new Error('未配置起点 CBID');
  const m = await qidianOnlineMax(book, pc, onLog);
  const all = loadPublishChapters(book);
  const localMax = all.length ? all[all.length - 1].num : 0;
  if (!m.ok) return { ok: false, platform: 'qidian', blocked: true, reason: m.reason, onlineMax: null, localMax, newCount: 0 };

  const newCh = all.filter(c => c.num > m.onlineMax);
  // 🛡️ 起点严格顺序预检：新章必须从 onlineMax + 1 起严格连续、无重号/断号
  if (newCh.length > 0) {
    const seq = validateSequentialChapters(newCh, { onlineMax: m.onlineMax });
    if (!seq.ok) {
      onLog({ level: 'error', msg: `⛔ 起点顺序校验未通过：${seq.reason}` });
      return {
        ok: false, platform: 'qidian', blocked: true, orderBlocked: true, reason: seq.reason, orderError: seq,
        onlineMax: m.onlineMax, localMax, newCount: newCh.length,
        from: newCh[0]?.num || null, to: newCh[newCh.length - 1]?.num || null,
      };
    }
  }
  const draftNums = new Set((m.drafts || []).map(d => d.num).filter(n => n > 0));
  const mode = pc.qidianMode || 'schedule';
  const perDay = Math.max(1, Math.min(4, parseInt(pc.chaptersPerDay, 10) || 2));
  const schedulePlan = mode === 'schedule'
    ? planQidianSchedule(newCh, {
      startDate: pc.scheduledStartDate || '',
      timeStr: pc.scheduledTime || '',
      chaptersPerDay: perDay,
      latestScheduleAt: m.latestScheduleAt || '',
    })
    : [];

  // 新书审核提醒：已发布 <= 1 章且累计已发+已定时 >= 5000 字时，起点可能尚未过新书审，提前预警
  const reviewCapRisk = (m.published.length <= 2) && (m.totalSubmittedWords >= 5000);

  return {
    ok: true,
    platform: 'qidian',
    onlineMax: m.onlineMax,
    onlineRead: m.read,
    floored: m.floored,
    maxPublished: m.maxPublished,
    maxScheduled: m.maxScheduled,
    publishedCount: m.published.length,
    scheduledCount: m.scheduled.length,
    draftCount: m.drafts.length,
    scheduledList: m.scheduled.map(s => ({ num: s.num, title: s.title, publishtime: s.publishtime })),
    draftList: m.drafts.map(d => ({ num: d.num, title: d.title, ccid: d.ccid, words: d.words })),
    latestScheduleAt: m.latestScheduleAt,
    totalSubmittedWords: m.totalSubmittedWords,
    reviewCapRisk,
    localMax,
    mode,
    chaptersPerDay: perDay,
    newCount: newCh.length,
    from: newCh[0]?.num || null,
    to: newCh[newCh.length - 1]?.num || null,
    titles: newCh.slice(0, 8).map(c => formatQidianTitle(c.num, c.title) + (draftNums.has(c.num) ? ' [草稿箱已有·直接复用]' : '')),
    schedulePlan: schedulePlan.slice(0, 12),
  };
}

// 真发：逐章发布/定时/存草稿到起点。
// 反风控纪律：
//   - 默认走 mode='schedule'（起点后台原生定时发布，错峰不扎堆）或 mode='draft'（仅存草稿箱，100%可逆）；
//   - mode='publish'（立即发布）强制单次最多 1 章，绝不在几分钟内连续点击立即发布；
//   - 草稿箱已有对应章号时直接复用 ccid，不制造重复草稿；
//   - 命中新书 5000 字未过审上限时体面中止，不硬顶重试；
//   - 复用同一个 UnzooClient、章间使用 8–18s 拟人随机间隔，支持外部 stopQidianPublish 中断。
export async function publishToQidian(book, { limit = 0, mode = '', draft = false, onLog = () => {} } = {}) {
  assertPlatform(book, 'qidian');
  const pc = book.publish || {};
  if (!pc.profilePath) throw new Error('未配置起点账号(Unzoo profilePath)');
  if (!pc.bookId) throw new Error('未配置起点 CBID');

  const cbid = String(pc.bookId);
  clearQidianStop(cbid);

  const effectiveMode = draft ? 'draft' : (mode || pc.qidianMode || 'schedule');
  const modeLabel = effectiveMode === 'schedule' ? '定时发布' : (effectiveMode === 'publish' ? '立即发布' : '存草稿箱');
  const client = new UnzooClient(pc.profilePath, onLog, 'write.qq.com', '起点作家专区', 'https://write.qq.com/portal/dashboard/books');

  onLog({ level: 'act', msg: `读取起点当前状态（模式：${modeLabel}）…` });
  const m = await qidianOnlineMax(book, pc, onLog, { client });
  if (!m.ok) {
    onLog({ level: 'error', msg: '⛔ 已中止发布：' + m.reason });
    return { ok: false, blocked: true, status: 'blocked', reason: m.reason, published: 0 };
  }

  const all = loadPublishChapters(book);
  // 草稿箱里已有的章：若本次是 draft 模式则跳过已存在草稿；若是 schedule/publish 模式则直接复用该 ccid
  const draftByNum = new Map();
  for (const d of (m.drafts || [])) {
    if (d.num > 0 && !draftByNum.has(d.num)) draftByNum.set(d.num, d);
  }

  let newCh = all.filter(c => c.num > m.onlineMax);
  if (effectiveMode === 'draft') {
    // 存草稿箱模式：先校验全部待处理新章（含已在草稿箱的）本身严格连续无缺号，再过滤掉草稿箱里已有的
    if (newCh.length > 0) {
      const seqDraft = validateSequentialChapters(newCh, { onlineMax: m.onlineMax });
      if (!seqDraft.ok) {
        onLog({ level: 'error', msg: `⛔ 起点顺序发布硬性拦截：${seqDraft.reason}` });
        return { ok: false, blocked: true, orderBlocked: true, status: 'blocked', reason: seqDraft.reason, orderError: seqDraft, published: 0 };
      }
    }
    newCh = newCh.filter(c => !draftByNum.has(c.num));
  }
  if (!newCh.length) {
    onLog({ level: 'info', msg: effectiveMode === 'draft' ? '没有需要新存草稿的章节（均已发/已定时/在草稿箱）' : '没有新章可发' });
    return { ok: true, status: 'idle', onlineMax: m.onlineMax, attempted: 0, published: 0 };
  }

  // 反风控护栏：立即发布严禁连续多章连发
  if (effectiveMode === 'publish' && newCh.length > 1) {
    onLog({ level: 'warn', msg: '🛡️ 起点反风控保护：立即发布单次最多发 1 章（避免短时间扎堆连发）。多章请改用「定时发布」或「仅存草稿箱」。本次只发第 ' + newCh[0].num + ' 章。' });
    newCh = newCh.slice(0, 1);
  } else if (limit > 0) {
    newCh = newCh.slice(0, limit);
  }

  // 🛡️ 起点严格顺序硬闸（schedule / publish 模式必须紧接 onlineMax + 1 严格连续递增）
  if (effectiveMode !== 'draft') {
    const seq = validateSequentialChapters(newCh, { onlineMax: m.onlineMax });
    if (!seq.ok) {
      onLog({ level: 'error', msg: `⛔ 起点顺序发布硬性拦截：${seq.reason}` });
      return { ok: false, blocked: true, orderBlocked: true, status: 'blocked', reason: seq.reason, orderError: seq, published: 0 };
    }
  }

  const perDay = Math.max(1, Math.min(4, parseInt(pc.chaptersPerDay, 10) || 2));
  const schedulePlan = effectiveMode === 'schedule'
    ? planQidianSchedule(newCh, {
      startDate: pc.scheduledStartDate || '',
      timeStr: pc.scheduledTime || '',
      chaptersPerDay: perDay,
      latestScheduleAt: m.latestScheduleAt || '',
    })
    : [];

  // 🛡️ 校验定时排期时间严格递增（绝不允许后章定时早于前章）
  for (let i = 1; i < schedulePlan.length; i++) {
    if (String(schedulePlan[i].at) <= String(schedulePlan[i - 1].at)) {
      const msg = `定时排期时间异常倒退：第 ${schedulePlan[i].num} 章(${schedulePlan[i].at}) 不晚于第 ${schedulePlan[i - 1].num} 章(${schedulePlan[i - 1].at})，已中止发布`;
      onLog({ level: 'error', msg: '⛔ ' + msg });
      return { ok: false, blocked: true, orderBlocked: true, status: 'blocked', reason: msg, published: 0 };
    }
  }

  onLog({
    level: 'info',
    msg: `准备${modeLabel} ${newCh.length} 章：第 ${newCh[0].num}–${newCh[newCh.length - 1].num} 章` +
      (schedulePlan.length ? `（排期：${schedulePlan[0].at} → ${schedulePlan[schedulePlan.length - 1].at}）` : ''),
  });

  // 章间拟人间隔：最少 8 秒，默认 12 秒，再叠加 0–6 秒随机抖动
  const baseIntervalSec = Math.max(8, Number(pc.intervalSeconds) || 12);
  let published = 0, lastChapter = null, error = null, status = 'done', reviewCapHit = false;

  try {
    for (let idx = 0; idx < newCh.length; idx++) {
      if (isQidianStopping(cbid)) {
        status = 'stopped';
        onLog({ level: 'warn', msg: '⏹ 收到停止指令，已优雅停止（已完成 ' + published + ' 章）' });
        break;
      }

      const c = newCh[idx];
      const qdTitle = formatQidianTitle(c.num, c.title);
      const slot = schedulePlan[idx] || null;
      const existingDraft = draftByNum.get(c.num);

      try {
        const r = await publishChapterToQidian({
          profilePath: pc.profilePath,
          cbid,
          title: qdTitle,
          content: c.content,
          mode: effectiveMode,
          scheduleDate: slot ? slot.date : '',
          scheduleTime: slot ? slot.time : '',
          existingDraftCcid: existingDraft ? existingDraft.ccid : '',
          confirm: true,
          client,
          onLog,
        });

        if (r.reviewCapHit) {
          reviewCapHit = true;
          status = 'review_cap';
          error = r.toast || '命中起点新书 5,000 字/5 章审核上限（已安全留在草稿箱，等过审后继续）';
          break;
        }
        if (!r.ok) {
          status = 'error';
          error = `第 ${c.num} 章${modeLabel}未确认成功：${r.toast || '未知原因'}`;
          onLog({ level: 'error', msg: error });
          break;
        }

        published++;
        lastChapter = { num: c.num, title: qdTitle, publishtime: r.publishtime || (slot ? slot.at : '') };

        // 发一章记一章（草稿箱不推高 publishedMax，避免下次排期跳过它）
        if (effectiveMode !== 'draft') {
          try {
            const patch = { lastPublishAt: Date.now(), publishedMax: Math.max(pc.publishedMax || 0, c.num) };
            if (slot?.date) patch.scheduledThrough = slot.date;
            setBookPublish(book.slug, patch);
            const hs = loadPublishedHashes(book);
            if (c.hash) hs[String(c.num)] = c.hash;
            savePublishedHashes(book, hs);
          } catch {}
        }
      } catch (e) {
        status = 'error';
        error = `第 ${c.num} 章失败：${String(e?.message || e)}`;
        onLog({ level: 'error', msg: error });
        break;
      }

      if (idx + 1 < newCh.length) {
        const waitMs = Math.round((baseIntervalSec + Math.random() * 6) * 1000);
        onLog({ level: 'info', msg: `⏳ 拟人间隔 ${Math.round(waitMs / 1000)} 秒后处理下一章…` });
        await new Promise(r => setTimeout(r, waitMs));
      }
    }
  } finally {
    clearQidianStop(cbid);
  }

  onLog({
    level: (!error && status === 'done') ? 'info' : 'warn',
    msg: `起点${modeLabel}结束：成功 ${published}/${newCh.length} 章${reviewCapHit ? '（命中新书5000字审核上限，已安全存草稿暂停）' : ''}${error && !reviewCapHit ? '，' + error : ''}`,
  });
  return { ok: !error || reviewCapHit, status, reviewCapHit, onlineMax: m.onlineMax, attempted: newCh.length, published, lastChapter, mode: effectiveMode, draft: effectiveMode === 'draft', error };
}

// ── 番茄「短故事（短篇）」一键合成发布/存草稿 ─────────────────────
// 根据书籍題材/标签自动推断番茄短故事 5 维分类（最多 8 个，第 1 个为主分类）
export function inferShortStoryCategories(book) {
  const pc = book?.publish || {};
  if (Array.isArray(pc.shortCategories) && pc.shortCategories.length) return pc.shortCategories;
  const text = [
    book?.title, book?.genre, book?.synopsis,
    book?.category?.mainCategory,
    JSON.stringify(book?.tags || {}),
  ].filter(Boolean).join(' ');

  const out = [];
  // 1. 主分类（必选 1 个）
  if (/悬疑|刑侦|破案|推理|凶杀|碎尸|奇案|惊悚|灵异|怪谈/.test(text)) out.push('悬疑惊悚');
  else if (/年代|90年代|80年代|七零|八零/.test(text)) out.push('年代');
  else if (/民国/.test(text)) out.push('民国旧影');
  else if (/古言|宫斗|宅斗/.test(text)) out.push('宫斗宅斗');
  else if (/历史|古代|大宋|大明|三国/.test(text)) out.push('历史古代');
  else if (/玄幻|仙侠|修仙/.test(text)) out.push('玄幻仙侠');
  else if (/甜宠/.test(text)) out.push('现言甜宠');
  else if (/虐恋|追妻/.test(text)) out.push('虐心婚恋');
  else out.push('都市日常');

  // 2. 情节 / 角色 / 情绪 / 背景（最多补满 8 个）
  const candidates = [
    [/推理|破案|刑侦|神探|法医/, '推理'],
    [/姐妹|表姐|闺蜜|女性互助/, '女性互助'],
    [/规则怪谈/, '规则怪谈'],
    [/民间奇闻|奇案/, '民间奇闻'],
    [/逆袭|打脸/, '打脸逆袭'],
    [/重生/, '重生'],
    [/穿越/, '穿越'],
    [/系统/, '系统'],
    [/末日/, '末日求生'],
    [/科幻/, '科幻'],
    [/法医|医生|解剖|医院|外科/, '医生'],
    [/特种兵|刑警|硬汉|老刑警/, '糙汉'],
    [/霸总|首富/, '首富'],
    [/惊悚|悬疑|凶案|碎尸/, '惊悚'],
    [/救赎|沉冤|昭雪/, '救赎'],
    [/爽文/, '爽文'],
    [/虐/, '虐文'],
    [/励志/, '励志'],
    [/现代|1996|90年代|都市/, '现代'],
    [/职场|公安局|医院|专案组/, '职场'],
    [/家庭|婚姻/, '家庭'],
    [/校园|夜校|大学/, '校园'],
  ];
  for (const [re, tag] of candidates) {
    if (out.length >= 8) break;
    if (re.test(text) && !out.includes(tag)) out.push(tag);
  }
  return out.slice(0, 8);
}

export async function publishShortStoryToFanqie(book, {
  draftOnly = true,
  trialRatio = 0.3,
  categories = null,
  itemId = '',
  onLog = () => {},
} = {}) {
  const pc = book?.publish || {};
  if (!pc.profilePath) throw new Error('未配置番茄账号(Unzoo profilePath)');
  const all = loadPublishChapters(book);
  if (!all.length) throw new Error('本地没有任何已写章节，无法发布短故事');

  const cats = (Array.isArray(categories) && categories.length)
    ? categories
    : inferShortStoryCategories(book);
  const useAI = pc.useAI !== false;
  const targetItemId = itemId || pc.shortItemId || '';
  // 封面：优先 pc.coverPath，其次书目录下 cover.png / cover.jpg（短故事封面不能出现人物）
  const coverPath = [pc.coverPath, book?.dir && path.join(book.dir, 'cover.png'), book?.dir && path.join(book.dir, 'cover.jpg')]
    .find(p => p && fs.existsSync(p)) || '';

  const res = await publishShortStoryOnFanqie({
    profilePath: pc.profilePath,
    itemId: targetItemId,
    title: pc.bookName || book.title,
    chapters: all,
    useAI,
    categories: cats,
    trialRatio: Number(pc.trialRatio || trialRatio) || 0.3,
    coverPath,
    draftOnly,
    onLog,
  });

  if (res?.ok && res.itemId) {
    try {
      setBookPublish(book.slug || book.id, {
        shortItemId: res.itemId,
        shortCategories: cats,
        lastShortPublishAt: Date.now(),
      });
    } catch {}
  }
  return res;
}
