// 全书故事逻辑体检与完结前强制防呆闸（确定性静态扫描，零模型开销）。
//
// 职责：
//   1. auditBookLogic(book)：扫全书章节，检测缺号、短章、段内重复、角色死而复生疑似穿帮、
//      残留 AI 符号/套话（*、#、——、【】、（本章完）、不是……而是……）及完本产物齐备度。
//   2. preFinishAudit(book)：番茄/多平台点「申请完结」前的强制门禁——
//      严禁自动完结；必须先核对本地是否有未同步的精修/重写章（对照 .published-hashes.json
//      与 git 提交记录），以及逻辑与完本产物是否全部清零，全部就绪后才允许人工确认完结。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execSync } from 'node:child_process';
import { finaleArtifacts } from './finaledone.mjs';

const DEATH_VERBS = '(当场毙命|气绝身亡|人头落地|已死|身死|伏诛|斩首|自刎身亡|咽了气|气绝|死了)';
const HYPOTHETICAL_RE = /(若|如果|要是|差点|没死|未死|以为|传言|假死|哪怕|装死|对外都传|对外只准传)/;
const SPEAK_VERBS = '(说道|冷笑|大笑|开口|喝道|问道|叹道|拱手|起身|挥手|怒吼|低声道)';

function walkChapterFiles(bookDir) {
  const root = path.join(bookDir || '', 'chapters');
  const out = [];
  if (!fs.existsSync(root)) return out;
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/\.txt$/i.test(e.name)) continue;
      const m = /^(\d{1,4})/.exec(e.name);
      if (!m) continue;
      out.push({ num: parseInt(m[1], 10), name: e.name, path: p });
    }
  };
  walk(root);
  out.sort((a, b) => a.num - b.num);
  return out;
}

function sha1(text) {
  return crypto.createHash('sha1').update(String(text || ''), 'utf8').digest('hex');
}

// 从 novel_bible.md 自动提取主要角色名（供未显式传 chars 时使用）
export function extractBibleCharacters(bookDir, limit = 16) {
  let bible = '';
  try { bible = fs.readFileSync(path.join(bookDir, 'novel_bible.md'), 'utf8'); } catch { return []; }
  const names = new Set();
  for (const m of bible.matchAll(/\*\*([\u4e00-\u9fff]{2,4})\*\*/g)) {
    const w = m[1];
    if (!/^(书名|题材|定位|主角|配角|反派|男主|女主|核心|世界|时代|风格|节奏|卖点|规划|目标|状态|简介|爽点|金手指|人物|势力)$/.test(w)) {
      names.add(w);
    }
    if (names.size >= limit) break;
  }
  return [...names];
}

// ── 1. 全书故事逻辑体检 ─────────────────────────────────────────
export function auditBookLogic(book, { chars = null, minHanzi = 1200 } = {}) {
  const dir = typeof book === 'string' ? book : (book?.dir || '');
  const chs = walkChapterFiles(dir);
  const maxChapter = chs.length ? chs[chs.length - 1].num : 0;
  const numSet = new Set(chs.map(c => c.num));
  const missingNums = [];
  for (let i = 1; i <= maxChapter; i++) {
    if (!numSet.has(i)) missingNums.push(i);
  }

  const watchChars = Array.isArray(chars) && chars.length ? chars : extractBibleCharacters(dir);
  const charState = {};
  for (const c of watchChars) {
    charState[c] = { firstDeath: 0, deathSnippet: '', speaksAfterDeath: [] };
  }

  const shortChapters = [];
  const duplicateParagraphs = [];
  const aiSymbolChapters = [];
  let totalDash = 0;
  let totalBrackets = 0;
  let totalStars = 0;
  let totalEndTags = 0;

  for (const ch of chs) {
    let txt = '';
    try { txt = fs.readFileSync(ch.path, 'utf8'); } catch { continue; }
    const hanzi = (txt.match(/[\u4e00-\u9fff]/g) || []).length;
    if (hanzi < minHanzi) shortChapters.push({ num: ch.num, file: ch.name, hanzi });

    // 重复段落检查
    const paras = txt.split(/\r?\n\s*\r?\n/).map(p => p.trim()).filter(p => p.length > 35);
    const seen = new Set();
    let dupCnt = 0;
    for (const p of paras) {
      if (seen.has(p)) dupCnt++;
      else seen.add(p);
    }
    if (dupCnt > 0) duplicateParagraphs.push({ num: ch.num, file: ch.name, count: dupCnt });

    // AI 痕迹符号统计
    const stars = (txt.match(/[*＊]+/g) || []).length;
    const dashes = (txt.match(/——/g) || []).length;
    const brackets = (txt.match(/【[^】]{1,18}】/g) || []).length;
    const endTags = (txt.match(/[（(【](本章完|全书完|未完待续)[）)】]/g) || []).length;
    const notBut = (txt.match(/不是[^，。！？\n]{1,18}而是/g) || []).length;
    totalStars += stars;
    totalDash += dashes;
    totalBrackets += brackets;
    totalEndTags += endTags;
    if (stars > 0 || endTags > 0 || dashes > 5 || brackets > 2 || notBut > 0) {
      aiSymbolChapters.push({ num: ch.num, file: ch.name, stars, dashes, brackets, endTags, notBut });
    }

    // 角色死而复生疑似穿帮扫描
    for (const c of watchChars) {
      if (!txt.includes(c)) continue;
      const st = charState[c];
      if (!st.firstDeath) {
        const reDeath = new RegExp(`${c}[^。！？\\n]{0,14}${DEATH_VERBS}`);
        const dm = reDeath.exec(txt);
        if (dm) {
          const ctx = txt.slice(Math.max(0, dm.index - 14), dm.index + dm[0].length);
          if (!HYPOTHETICAL_RE.test(ctx)) {
            st.firstDeath = ch.num;
            st.deathSnippet = dm[0].slice(0, 32);
          }
        }
      } else {
        const reSpeak = new RegExp(`${c}[^。！？\\n]{0,8}${SPEAK_VERBS}`);
        if (reSpeak.test(txt)) st.speaksAfterDeath.push(ch.num);
      }
    }
  }

  const resurrections = Object.entries(charState)
    .filter(([, st]) => st.firstDeath > 0 && st.speaksAfterDeath.length > 0)
    .map(([name, st]) => ({
      name,
      diedAt: st.firstDeath,
      snippet: st.deathSnippet,
      laterChapters: st.speaksAfterDeath,
    }));

  const finale = finaleArtifacts({ dir });
  const ok = missingNums.length === 0
    && shortChapters.length === 0
    && duplicateParagraphs.length === 0
    && resurrections.length === 0
    && aiSymbolChapters.length === 0;

  return {
    ok,
    chapterCount: chs.length,
    maxChapter,
    missingNums,
    shortChapters,
    duplicateParagraphs,
    resurrections,
    aiSymbols: {
      totalStars,
      totalDash,
      totalBrackets,
      totalEndTags,
      flaggedChapters: aiSymbolChapters,
    },
    finale,
  };
}

// 检测本地是否存在尚未同步到平台的精修/重写章：
//   1) 若有 .published-hashes.json，按内容 SHA1 对比；
//   2) 若无基线且有 .git 与 book.publish.lastPublishAt，则检查 lastPublishAt 之后的 git 提交改动章号。
export function findUnsyncedRewrites(book) {
  const dir = book?.dir || '';
  if (!dir || !fs.existsSync(dir)) return { chapters: [], source: 'none' };
  const pubMax = Number(book?.publish?.publishedMax) || 0;
  const chs = walkChapterFiles(dir).filter(c => pubMax <= 0 || c.num <= pubMax);

  const hashesPath = path.join(dir, '.published-hashes.json');
  if (fs.existsSync(hashesPath)) {
    try {
      const hashes = JSON.parse(fs.readFileSync(hashesPath, 'utf8'));
      const changed = [];
      for (const c of chs) {
        const base = hashes[String(c.num)];
        if (!base) continue;
        const cur = sha1(fs.readFileSync(c.path, 'utf8').trim());
        if (cur !== base) changed.push(c.num);
      }
      if (changed.length) return { chapters: changed, source: 'hashes' };
    } catch {}
  }

  // 回退：检查 lastPublishAt 之后的 git 改动章节
  const lastPubMs = Number(book?.publish?.lastPublishAt) || 0;
  if (lastPubMs > 0 && fs.existsSync(path.join(dir, '.git'))) {
    try {
      const sinceIso = new Date(lastPubMs).toISOString();
      const raw = execSync(`git log --since="${sinceIso}" --name-only --pretty=""`, { cwd: dir, encoding: 'utf8' });
      const nums = new Set();
      for (const line of raw.split(/\r?\n/)) {
        if (!line.includes('chapters/')) continue;
        const m = /(\d{1,4})_/.exec(path.basename(line));
        if (m) {
          const n = parseInt(m[1], 10);
          if (pubMax <= 0 || n <= pubMax) nums.add(n);
        }
      }
      return { chapters: [...nums].sort((a, b) => a - b), source: 'git' };
    } catch {}
  }

  return { chapters: [], source: 'none' };
}

// ── 2. 完结前强制防呆核查（严禁自动完结；必须更新完毕再人工确认） ──
export function preFinishAudit(book, { chars = null, minHanzi = 1200 } = {}) {
  const logic = auditBookLogic(book, { chars, minHanzi });
  const unsynced = findUnsyncedRewrites(book);
  const blockers = [];

  if (!logic.finale.ok) {
    blockers.push(`完本产物不齐：缺少 ${logic.finale.missing.join('、')}`);
  }
  if (unsynced.chapters.length > 0) {
    const preview = unsynced.chapters.slice(0, 10).join('、') + (unsynced.chapters.length > 10 ? '…' : '');
    blockers.push(`本地有 ${unsynced.chapters.length} 章精修尚未同步至平台（第 ${preview} 章）——完结后平台会永久锁死历史章，必须先同步覆盖`);
  }
  if (logic.resurrections.length > 0) {
    blockers.push(`检测到 ${logic.resurrections.length} 条疑似角色死而复生逻辑冲突（${logic.resurrections.map(r => r.name).join('、')}）`);
  }
  if (logic.duplicateParagraphs.length > 0) {
    blockers.push(`检测到 ${logic.duplicateParagraphs.length} 章存在重复段落`);
  }
  if (logic.aiSymbols.flaggedChapters.length > 0) {
    blockers.push(`检测到 ${logic.aiSymbols.flaggedChapters.length} 章存在残留 AI 符号/套话`);
  }

  return {
    readyToFinish: blockers.length === 0,
    autoFinishForbidden: true,
    blockers,
    unsyncedCount: unsynced.chapters.length,
    unsyncedChapters: unsynced.chapters,
    unsyncedSource: unsynced.source,
    logic,
  };
}
