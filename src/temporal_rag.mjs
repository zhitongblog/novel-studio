// 百万字级本地时序章节检索（Zero-Dependency Chinese BM25 + Strict Temporal Cutoff）
//
// 核心价值：
//   1. 写百万字超长篇（如 560 章/181 万字）时，自动精准召回几百章前出场的配角、旧物、誓言与伏笔；
//   2. 严格执行时间截断（chapterNum < beforeChapter）：回改/补写第 N 章时绝不召回 >= N 章内容，0 剧透穿帮；
//   3. 零外部依赖（不装 SQLite/LanceDB 原生二进制，全平台即开即用），增量缓存于 .studio/temporal_index.json。

import fs from 'node:fs';
import path from 'node:path';
import { listBookChapters, collectKnownEntities } from './impact.mjs';

const INDEX_VERSION = 1;
const CHUNK_TARGET_CHARS = 420;

const STOP_BIGRAMS = new Set([
  '一个', '这个', '那个', '什么', '怎么', '没有', '不是', '已经', '现在', '时候', '知道', '觉得', '看着', '说道',
  '问道', '笑道', '自己', '我们', '你们', '他们', '可以', '不能', '不会', '不要', '突然', '忽然', '立刻', '马上',
  '顿时', '接着', '然后', '终于', '果然', '竟然', '居然', '但是', '可是', '不过', '然而', '只是', '虽然', '因为',
  '所以', '如果', '要是', '还是', '同时', '此时', '此刻', '刚才', '之前', '之后', '出来', '进去', '出去', '进来',
  '起来', '下来', '过来', '过去', '回去', '回来', '一声', '一下', '一道', '一片', '一丝', '一点', '一些', '一切',
]);

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

// 中文 2-gram + 3-gram 混合分词器（兼顾召回率与专名区分度，零外部依赖）
export function tokenizeZh(text, { includeTrigrams = true } = {}) {
  const s = String(text || '');
  const tokens = [];
  // 英文/数字词
  for (const m of s.matchAll(/[a-zA-Z0-9]{2,}/g)) {
    tokens.push(m[0].toLowerCase());
  }
  // 连续汉字串切 2-gram 与 3-gram
  for (const m of s.matchAll(/[\u4e00-\u9fff]{2,}/g)) {
    const run = m[0];
    for (let i = 0; i <= run.length - 2; i++) {
      const g2 = run.slice(i, i + 2);
      if (!STOP_BIGRAMS.has(g2)) tokens.push(g2);
      if (includeTrigrams && i <= run.length - 3) {
        tokens.push(run.slice(i, i + 3));
      }
    }
  }
  return tokens;
}

// 将单章正文按自然段切分为约 420 字的块（保留段落完整性）
function chunkChapterText(text, targetChars = CHUNK_TARGET_CHARS) {
  const paras = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const chunks = [];
  let buf = [];
  let len = 0;
  for (const p of paras) {
    if (len > 0 && len + p.length > targetChars) {
      chunks.push(buf.join('\n'));
      buf = [p];
      len = p.length;
    } else {
      buf.push(p);
      len += p.length;
    }
  }
  if (buf.length) chunks.push(buf.join('\n'));
  return chunks;
}

function buildTermFreq(text) {
  const toks = tokenizeZh(text, { includeTrigrams: false });
  const tf = Object.create(null);
  for (const t of toks) tf[t] = (tf[t] || 0) + 1;
  return { tf, len: toks.length || 1 };
}

function indexPath(bookDir) {
  return path.join(bookDir, '.studio', 'temporal_index.json');
}

// 增量同步本地时序索引（仅重算 mtimeMs 变化的章节；560 章首次约 1 秒，热更新 <30ms）
export function syncTemporalIndex(bookDir) {
  const chapters = listBookChapters(bookDir);
  const fp = indexPath(bookDir);
  let cached = null;
  try {
    if (fs.existsSync(fp)) {
      const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
      if (parsed && parsed.version === INDEX_VERSION && parsed.chapters) cached = parsed;
    }
  } catch {}

  const prevMap = cached?.chapters || {};
  const nextChapters = {};
  let reindexed = 0;

  for (const ch of chapters) {
    const key = String(ch.num);
    const prev = prevMap[key];
    if (prev && prev.mtimeMs === ch.mtimeMs && prev.relPath === ch.relPath && Array.isArray(prev.chunks)) {
      nextChapters[key] = prev;
      continue;
    }
    const raw = readSafe(ch.absPath);
    const title = ch.filename.replace(/\.txt$/i, '').replace(/^\d{1,4}[_\-\s]*/, '').trim();
    const parts = chunkChapterText(raw);
    const chunks = parts.map((excerpt, idx) => {
      const { tf, len } = buildTermFreq(title + '\n' + excerpt);
      return { idx, len, excerpt: excerpt.slice(0, 520), tf };
    });
    nextChapters[key] = {
      num: ch.num,
      title,
      vol: ch.vol,
      relPath: ch.relPath,
      mtimeMs: ch.mtimeMs,
      chunks,
    };
    reindexed++;
  }

  const index = {
    version: INDEX_VERSION,
    updatedAt: new Date().toISOString(),
    chapterCount: chapters.length,
    chapters: nextChapters,
  };

  if (reindexed > 0 || !cached || Object.keys(prevMap).length !== chapters.length) {
    try {
      fs.mkdirSync(path.dirname(fp), { recursive: true });
      fs.writeFileSync(fp, JSON.stringify(index), 'utf8');
    } catch {}
  }

  return { index, reindexed, totalChapters: chapters.length };
}

// BM25 时序检索：严格只检索 num < beforeChapter 的章节！
export function searchBookHistory(bookDir, query, {
  beforeChapter = Infinity,
  excludeRecent = 0,
  topK = 6,
  boostNames = [],
  maxPerChapter = 1,
} = {}) {
  const t0 = Date.now();
  const qStr = String(query || '').trim();
  if (!qStr) return { ok: true, query: qStr, beforeChapter, indexedChapters: 0, elapsedMs: 0, hits: [] };

  const { index, totalChapters, reindexed } = syncTemporalIndex(bookDir);
  const cutoff = Number.isFinite(Number(beforeChapter)) ? Number(beforeChapter) - Math.max(0, Number(excludeRecent) || 0) : Infinity;

  // 收集满足时序截断条件的全部候选块
  const docs = [];
  let totalLen = 0;
  for (const ch of Object.values(index.chapters)) {
    if (ch.num >= cutoff) continue;
    for (const ck of ch.chunks) {
      docs.push({ num: ch.num, title: ch.title, vol: ch.vol, relPath: ch.relPath, chunk: ck });
      totalLen += ck.len;
    }
  }

  if (!docs.length) {
    return { ok: true, query: qStr, beforeChapter: cutoff, indexedChapters: totalChapters, reindexed, elapsedMs: Date.now() - t0, hits: [] };
  }

  const avgdl = totalLen / docs.length;
  const qTokens = [...new Set(tokenizeZh(qStr, { includeTrigrams: false }))];
  const exactPhrases = [...new Set([
    ...qStr.split(/[\s,，。！？；;、|]+/).map(s => s.trim()).filter(s => s.length >= 2 && s.length <= 12),
    ...boostNames.filter(n => n && qStr.includes(n)),
  ])];

  // 计算截断语料库内的 DF
  const df = new Map();
  for (const qt of qTokens) {
    let c = 0;
    for (const d of docs) if (d.chunk.tf[qt]) c++;
    if (c > 0) df.set(qt, c);
  }

  const N = docs.length;
  const k1 = 1.5;
  const b = 0.75;
  const scored = [];

  for (const d of docs) {
    let score = 0;
    const matchedTerms = [];
    for (const [qt, docFreq] of df.entries()) {
      const f = d.chunk.tf[qt] || 0;
      if (!f) continue;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (d.chunk.len / avgdl))));
      matchedTerms.push(qt);
    }
    if (score <= 0) continue;

    // 精确短语 / 专名命中加权
    const fullText = d.title + '\n' + d.chunk.excerpt;
    for (const ph of exactPhrases) {
      if (fullText.includes(ph)) {
        score += 3.5 * Math.min(3, ph.length / 2);
        if (!matchedTerms.includes(ph)) matchedTerms.unshift(ph);
      }
    }

    scored.push({
      num: d.num,
      title: d.title,
      vol: d.vol,
      relPath: d.relPath,
      score: Number(score.toFixed(3)),
      matchedTerms: matchedTerms.slice(0, 6),
      excerpt: d.chunk.excerpt,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.num - b.num);

  // 每章最多取 maxPerChapter 块，保证跨多章的广度召回
  const perCh = new Map();
  const hits = [];
  for (const item of scored) {
    const cnt = perCh.get(item.num) || 0;
    if (cnt >= maxPerChapter) continue;
    perCh.set(item.num, cnt + 1);
    hits.push(item);
    if (hits.length >= topK) break;
  }

  return {
    ok: true,
    query: qStr,
    beforeChapter: Number.isFinite(cutoff) ? cutoff : null,
    indexedChapters: totalChapters,
    reindexed,
    matchedChunks: scored.length,
    elapsedMs: Date.now() - t0,
    hits,
  };
}

// 自动从下一批大纲/上一章结尾抽取高信号检索词，供 contextpack 注入「历史前文时序召回」
export function retrieveTemporalContext(bookDir, {
  beforeChapter,
  queryText = '',
  topK = 5,
  maxChars = 2200,
} = {}) {
  if (!bookDir || !beforeChapter || beforeChapter <= 5) {
    return { promptBlock: '', hits: [], queryTerms: [] };
  }

  const known = collectKnownEntities(bookDir);
  const src = String(queryText || '');
  const terms = [];

  // 1) 优先抽已知人名/地名/物件在当前大纲与上章结尾里出现过的
  for (const name of known) {
    if (src.includes(name)) terms.push(name);
    if (terms.length >= 12) break;
  }
  // 2) 补充显式《...》【...】项
  for (const m of src.matchAll(/[《【「『]([\u4e00-\u9fff0-9]{2,10})[》】」』]/g)) {
    if (!terms.includes(m[1])) terms.push(m[1]);
    if (terms.length >= 16) break;
  }

  const query = terms.length >= 2 ? terms.join(' ') : src.slice(0, 300);
  if (!query.trim()) return { promptBlock: '', hits: [], queryTerms: [] };

  // excludeRecent=2：跳过紧邻的上一两章（已有 lastChapterTail），专门捞更早之前的历史记忆
  const res = searchBookHistory(bookDir, query, {
    beforeChapter,
    excludeRecent: 2,
    topK,
    boostNames: terms,
    maxPerChapter: 1,
  });

  if (!res.hits.length) return { promptBlock: '', hits: [], queryTerms: terms };

  const lines = [
    `## 🧭 历史前文时序召回（严格截断于第 ${beforeChapter} 章之前，防百万字失忆）`,
    `> 检索锚点：${terms.slice(0, 10).join('、') || '当前大纲与上章结尾'}`,
    '',
  ];
  let used = lines.join('\n').length;
  const keptHits = [];
  for (const h of res.hits) {
    const snippet = h.excerpt.replace(/\r?\n+/g, ' ').slice(0, 320);
    const block = `- **第 ${String(h.num).padStart(3, '0')} 章《${h.title}》**（命中：${h.matchedTerms.slice(0, 4).join('、')}）：${snippet}`;
    if (used + block.length + 2 > maxChars) break;
    lines.push(block);
    used += block.length + 2;
    keptHits.push(h);
  }

  return {
    promptBlock: keptHits.length ? lines.join('\n') : '',
    hits: keptHits,
    queryTerms: terms,
    elapsedMs: res.elapsedMs,
  };
}
