// 改旧章「下游冲突扫描引擎」（Downstream Impact & Conflict Scanner）
//
// 解决长篇网文最大痛点：回改第 N 章（砍掉毒点桥段、改掉道具/人名/数值/结尾钩子）后，
// 后续已写章节（N+1..N+K）、未定稿分章大纲、连续性台账与伏笔账本里仍残留旧设定导致穿帮。
// 纯确定性本地引擎（0 Token、毫秒级），同时可输出最小改动 Diff 审校提示词交给模型做精准修补。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { loadCanonicalState, loadPayoffLedger, listSnapshots } from './quality_v2.mjs';

const STOP_TERMS = new Set([
  '一个', '这个', '那个', '什么', '怎么', '为什么', '没有', '不是', '已经', '现在', '时候', '东西', '地方', '事情',
  '知道', '觉得', '看着', '听见', '听到', '看见', '看到', '说道', '问道', '笑道', '冷笑', '沉默', '点头', '摇头',
  '转身', '抬头', '低头', '起身', '坐下', '开口', '闭眼', '睁眼', '心里', '心中', '眼神', '目光', '声音', '脸色',
  '眉头', '手指', '手掌', '脚步', '身影', '身形', '气息', '空气', '四周', '周围', '眼前', '面前', '身后', '背后',
  '里面', '外面', '上面', '下面', '旁边', '中间', '一边', '一面', '一样', '一般', '一下', '一声', '一阵', '一道',
  '一片', '一丝', '一点', '一些', '一切', '所有', '全部', '自己', '我们', '你们', '他们', '她们', '大家', '众人',
  '别人', '他人', '有人', '没人', '可以', '不能', '不会', '不要', '不用', '必须', '应该', '能够', '可能', '或许',
  '突然', '忽然', '猛地', '立刻', '马上', '顿时', '随即', '接着', '然后', '随后', '片刻', '半晌', '良久', '许久',
  '终于', '果然', '竟然', '居然', '甚至', '而且', '但是', '可是', '不过', '然而', '只是', '虽然', '因为', '所以',
  '如果', '要是', '哪怕', '就算', '只要', '只有', '还是', '或者', '以及', '并且', '同时', '此时', '此刻', '这时',
  '这时', '当时', '刚才', '之前', '之后', '以后', '以前', '今天', '今晚', '明天', '昨天', '昨晚', '今夜', '昨夜',
  '缓缓', '慢慢', '轻轻', '重重', '微微', '淡淡', '冷冷', '深深', '静静', '暗暗', '默默', '紧紧', '死死', '狠狠',
  '十分', '非常', '格外', '极其', '有些', '有点', '几分', '几乎', '完全', '彻底', '根本', '压根', '居然', '竟然',
  '出来', '进去', '出去', '进来', '起来', '下来', '过来', '过去', '回去', '回来', '上去', '下去', '打开', '关上',
  '拿起', '放下', '伸手', '抬手', '摆手', '挥手', '转身', '迈步', '走过去', '走过来', '看过去', '看过来', '说罢',
  '自个儿', '为自个', '时辰前', '着热气', '老半天', '一气儿', '这会儿', '那会儿', '压根儿', '大伙儿', '一眨眼',
]);

function readSafe(p) {
  try { return fs.readFileSync(p, 'utf8'); } catch { return ''; }
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/');
}

function parseChapterNum(filename) {
  const m = String(filename || '').match(/^(\d{1,4})/);
  return m ? parseInt(m[1], 10) : 0;
}

function parseChapterTitle(filename, content = '') {
  const firstLine = (String(content || '').split(/\r?\n/)[0] || '').trim();
  const mHead = firstLine.match(/^第\s*\d+\s*章[：:\s]+(.+)$/);
  if (mHead && mHead[1].trim().length >= 2 && mHead[1].trim().length <= 40) {
    return mHead[1].trim();
  }
  return String(filename || '')
    .replace(/\.txt$/i, '')
    .replace(/^\d{1,4}[_\-\s]*/, '')
    .trim();
}

// 递归列出全书 chapters/ 下所有章节文件（按全局章号升序）
export function listBookChapters(bookDir) {
  const cdir = path.join(bookDir, 'chapters');
  const out = [];
  const walk = (dir, vol) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, e.name);
      } else if (/\.txt$/i.test(e.name)) {
        const num = parseChapterNum(e.name);
        if (!num) continue;
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch {}
        out.push({
          num,
          filename: e.name,
          vol: vol || '',
          relPath: normPath(path.relative(bookDir, full)),
          absPath: full,
          mtimeMs,
        });
      }
    }
  };
  walk(cdir, '');
  out.sort((a, b) => a.num - b.num || a.relPath.localeCompare(b.relPath));
  return out;
}

// 从 gate.json / continuity_ledger.md / canonical_state.json 收集已知专名（角色/道具/地名）
export function collectKnownEntities(bookDir) {
  const set = new Set();
  const add = (s) => {
    const t = String(s || '').trim();
    if (t.length >= 2 && t.length <= 10 && !STOP_TERMS.has(t) && /[\u4e00-\u9fff]/.test(t)) {
      set.add(t);
    }
  };
  try {
    const gate = JSON.parse(readSafe(path.join(bookDir, 'gate.json')) || '{}');
    for (const n of (gate.names || [])) add(n);
    for (const pair of (gate.aliases || [])) {
      if (Array.isArray(pair)) pair.forEach(add);
    }
  } catch {}
  try {
    const state = loadCanonicalState(bookDir);
    for (const layer of ['character_runtime', 'world', 'timeline']) {
      for (const k of Object.keys(state[layer] || {})) add(k);
    }
  } catch {}
  const ledger = readSafe(path.join(bookDir, 'continuity_ledger.md'));
  if (ledger) {
    for (const m of ledger.matchAll(/\*\*([\u4e00-\u9fff]{2,8})\*\*/g)) add(m[1]);
    for (const m of ledger.matchAll(/[【《「]([\u4e00-\u9fff0-9]{2,10})[】》」]/g)) add(m[1]);
  }
  return [...set];
}

// 解析旧版基线正文（优先：最新章节快照 → git 脏工作区 HEAD → git 最近一次修改该章号前的提交）
export function resolveOldChapterBaseline(bookDir, chapterEntry) {
  if (!chapterEntry) return { ok: false, reason: '章节不存在' };
  const pad3 = String(chapterEntry.num).padStart(3, '0');
  const targetRel = normPath(chapterEntry.relPath);

  // 1) 查 .studio/snapshots/ 中针对该章（或同章号）的最新章节快照
  try {
    const snaps = listSnapshots(bookDir).filter(s => s.scope === 'chapter');
    for (const meta of snaps) {
      const sp = path.join(bookDir, '.studio', 'snapshots', `${meta.id}.json`);
      const full = JSON.parse(readSafe(sp) || 'null');
      const sRel = normPath(full?.payload?.relPath || '');
      const sNum = parseChapterNum(path.basename(sRel));
      if (full?.payload?.content && (sRel === targetRel || sNum === chapterEntry.num)) {
        return {
          ok: true,
          source: `snapshot:${meta.id}`,
          oldText: full.payload.content,
          oldTitle: parseChapterTitle(path.basename(sRel), full.payload.content),
          oldRelPath: sRel,
        };
      }
    }
  } catch {}

  // 2) 若是 git 仓库，优先比对 HEAD（工作区有未提交修改）或 HEAD~1（刚提交过，兼容重命名）
  if (fs.existsSync(path.join(bookDir, '.git'))) {
    const git = (args) => spawnSync('git', ['-C', bookDir, '-c', 'core.quotepath=false', ...args], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
      windowsHide: true,
    });

    // 2a) 检查当前文件在工作区是否有未提交改动
    const st = git(['status', '--porcelain', '--', targetRel]);
    if (st.status === 0 && (st.stdout || '').trim()) {
      const headShow = git(['show', `HEAD:${targetRel}`]);
      if (headShow.status === 0 && headShow.stdout) {
        return {
          ok: true,
          source: 'git:HEAD',
          oldText: headShow.stdout,
          oldTitle: parseChapterTitle(path.basename(targetRel), headShow.stdout),
          oldRelPath: targetRel,
        };
      }
    }

    // 2b) 在 git 历史里找上一次该章号对应的旧版本（支持改名，如 015_旧名.txt → 015_新名.txt）
    const logRes = git(['log', '-n', '20', '--name-status', '--pretty=format:COMMIT:%H']);
    if (logRes.status === 0 && logRes.stdout) {
      const blocks = logRes.stdout.split(/^COMMIT:/m).slice(1);
      for (const blk of blocks) {
        const lines = blk.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        const hash = lines[0];
        if (!hash) continue;
        // 找本提交涉及此章号的修改/删除/新增
        let matchedOldPath = '';
        let touchedThisCh = false;
        for (const l of lines.slice(1)) {
          const parts = l.split('\t');
          const status = parts[0] || '';
          const p1 = normPath(parts[1] || '');
          const p2 = normPath(parts[2] || '');
          const n1 = parseChapterNum(path.basename(p1));
          const n2 = parseChapterNum(path.basename(p2));
          if (p1 === targetRel || p2 === targetRel || n1 === chapterEntry.num || n2 === chapterEntry.num) {
            touchedThisCh = true;
            if (status.startsWith('D') || status.startsWith('R') || status.startsWith('M')) {
              if (n1 === chapterEntry.num && p1.endsWith('.txt')) matchedOldPath = p1;
            }
          }
        }
        if (touchedThisCh) {
          const parentPath = matchedOldPath || targetRel;
          const prevShow = git(['show', `${hash}^:${parentPath}`]);
          if (prevShow.status === 0 && prevShow.stdout) {
            return {
              ok: true,
              source: `git:${hash.slice(0, 7)}^`,
              oldText: prevShow.stdout,
              oldTitle: parseChapterTitle(path.basename(parentPath), prevShow.stdout),
              oldRelPath: parentPath,
            };
          }
          // 若同提交是删旧名 + 建新名，尝试在 parent 树里按章号前缀搜旧文件
          const lsParent = git(['ls-tree', '-r', '--name-only', `${hash}^`, 'chapters']);
          if (lsParent.status === 0 && lsParent.stdout) {
            const hit = lsParent.stdout.split(/\r?\n/).map(normPath).find(p => {
              const bn = path.basename(p);
              return /\.txt$/i.test(bn) && (bn.startsWith(pad3) || parseChapterNum(bn) === chapterEntry.num);
            });
            if (hit) {
              const prevShow2 = git(['show', `${hash}^:${hit}`]);
              if (prevShow2.status === 0 && prevShow2.stdout) {
                return {
                  ok: true,
                  source: `git:${hash.slice(0, 7)}^`,
                  oldText: prevShow2.stdout,
                  oldTitle: parseChapterTitle(path.basename(hit), prevShow2.stdout),
                  oldRelPath: hit,
                };
              }
            }
          }
        }
      }
    }
  }

  return { ok: false, reason: '未找到旧版章节基线（请先创建章节快照、或传入 oldText、或在 git 仓库中对比历史版本）' };
}

function countOccurrences(text, term) {
  if (!text || !term) return 0;
  let count = 0;
  let pos = 0;
  while ((pos = text.indexOf(term, pos)) !== -1) {
    count++;
    pos += term.length;
  }
  return count;
}

function bigramSet(s) {
  const clean = String(s || '').replace(/[^\u4e00-\u9fff0-9a-zA-Z]/g, '');
  const set = new Set();
  for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2));
  return set;
}

function jaccardSimilarity(a, b) {
  const sa = bigramSet(a);
  const sb = bigramSet(b);
  if (!sa.size && !sb.size) return 1;
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const x of sa) if (sb.has(x)) inter++;
  return inter / (sa.size + sb.size - inter);
}

// 从标题或短语里切出高信号名词/动宾片段（如「特困孤儿也要去送外卖」→「特困孤儿」「送外卖」「外卖」）
function extractTitleAnchors(title) {
  const out = [];
  const segs = String(title || '').split(/[，,。！？：:\s、·—\-]+/).map(s => s.trim()).filter(Boolean);
  for (const seg of segs) {
    const clean = seg.replace(/[^\u4e00-\u9fff0-9]/g, '');
    if (clean.length >= 2 && clean.length <= 6 && !STOP_TERMS.has(clean)) out.push(clean);
    // 剥离高频连接虚词（也要去/还要/居然/竟然/竟然去/的/了）
    const subParts = clean.split(/也要去|还要去|也要|都要|去|的|了|着|在|把|被|给|向|从|与|和/).filter(x => x.length >= 2);
    for (const p of subParts) {
      if (p.length >= 2 && p.length <= 6 && !STOP_TERMS.has(p)) out.push(p);
      if (p.length === 3 && /^[送买拿吃看写找查抓杀斩破开取拿借还]/.test(p)) {
        out.push(p.slice(1)); // 如 送外卖 -> 外卖
      }
      if (p.length === 4 && !STOP_TERMS.has(p)) {
        out.push(p.slice(0, 2), p.slice(2));
      }
    }
  }
  return [...new Set(out)].filter(t => t.length >= 2 && !STOP_TERMS.has(t));
}

// 从旧文抽取高显著度候选词（书名号/方括号项 + 重复出现 2 次以上的 2-4 字实体短语 + 数量短语）
function extractSalientTerms(text, knownNames = []) {
  const scores = new Map();
  const bump = (term, kind, weight) => {
    const t = String(term || '').trim();
    if (t.length < 2 || t.length > 10 || STOP_TERMS.has(t)) return;
    if (/^[0-9一二三四五六七八九十百千万两]+$/.test(t)) return;
    const prev = scores.get(t);
    if (!prev || weight > prev.weight) scores.set(t, { term: t, kind, weight });
  };

  // 1) 已知专名（人名/组织/法宝）
  for (const name of knownNames) {
    if (text.includes(name)) bump(name, 'known_entity', 10);
  }

  // 2) 显式标记项：《...》【...】「...」『...』
  for (const m of text.matchAll(/[《【「『]([\u4e00-\u9fff0-9]{2,10})[》】」』]/g)) {
    bump(m[1], 'marked_item', 9);
  }

  // 3) 数量+具象单位（如 三万两 / 五十石 / 七天 / 二十步）
  for (const m of text.matchAll(/([一二三四五六七八九十两百千万\d]{1,5}(?:万两|千两|百两|两银子|万石|千石|万贯|万元|万块|块钱|步|丈|尺|寸|日|天|年|个月|小时|分钟|里|公里))/g)) {
    bump(m[1], 'quantity', 6);
  }

  // 4) 重复出现 ≥ 2 次的 2-4 字实词片段（用于捕捉「外卖」「食盒」「烧饼」「井边」等关键物件/桥段）
  const freq2 = new Map();
  const freq3 = new Map();
  const runs = text.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of runs) {
    for (let i = 0; i <= run.length - 2; i++) {
      const g2 = run.slice(i, i + 2);
      if (!STOP_TERMS.has(g2)) freq2.set(g2, (freq2.get(g2) || 0) + 1);
      if (i <= run.length - 3) {
        const g3 = run.slice(i, i + 3);
        if (!STOP_TERMS.has(g3)) freq3.set(g3, (freq3.get(g3) || 0) + 1);
      }
    }
  }
  const badEdge = /^[的了是在有和与把被给就也都还又却才再更最很太挺极其一不这那他她它我你谁哪什怎吗呢吧啊呀哦嗯]/;
  const badEnd = /[的了是在有和与把被给就也都还又却才再更最吗呢吧啊呀哦嗯着过]$/;
  for (const [g, c] of freq3) {
    if (c >= 2 && !badEdge.test(g) && !badEnd.test(g)) bump(g, 'phrase', 7);
  }
  for (const [g, c] of freq2) {
    if (c >= 3 && !badEdge.test(g) && !badEnd.test(g)) bump(g, 'phrase', 5);
  }

  return scores;
}

// 对比旧章与新章，提炼所有可能引发下游穿帮的变更点
export function extractChapterChanges(oldText, newText, { oldTitle = '', newTitle = '', knownNames = [] } = {}) {
  const oText = String(oldText || '');
  const nText = String(newText || '');
  const oHanzi = (oText.match(/[\u4e00-\u9fff]/g) || []).length;
  const nHanzi = (nText.match(/[\u4e00-\u9fff]/g) || []).length;

  const titleChanged = Boolean(oldTitle && newTitle && oldTitle.trim() !== newTitle.trim());
  const oldTail = oText.trim().slice(-400);
  const newTail = nText.trim().slice(-400);
  const tailSimilarity = Number(jaccardSimilarity(oldTail, newTail).toFixed(3));
  const tailChanged = tailSimilarity < 0.52;

  const oldTerms = extractSalientTerms(oText, knownNames);
  const newTerms = extractSalientTerms(nText, knownNames);

  // 标题变更中消失的关键词给予最高权重（如「送外卖」「特困孤儿」）
  if (titleChanged) {
    for (const anchor of extractTitleAnchors(oldTitle)) {
      if (!newTitle.includes(anchor)) {
        oldTerms.set(anchor, { term: anchor, kind: 'title_anchor', weight: 12 });
      }
    }
  }

  const removedRaw = [];
  for (const info of oldTerms.values()) {
    const oCnt = countOccurrences(oText, info.term) + (oldTitle.includes(info.term) ? 2 : 0);
    const nCnt = countOccurrences(nText, info.term) + (newTitle.includes(info.term) ? 2 : 0);
    if (oCnt > 0 && nCnt === 0) {
      removedRaw.push({
        term: info.term,
        kind: info.kind,
        oldCount: oCnt,
        newCount: 0,
        weight: info.weight + Math.min(4, oCnt),
        inTail: oldTail.includes(info.term),
      });
    }
  }

  // 去冗余子串（若 3 字词和其 2 字子词都被移除，优先保留更有信息量的长词，但保留标题锚点与已知专名）
  removedRaw.sort((a, b) => b.weight - a.weight || b.term.length - a.term.length);
  const removedEntities = [];
  for (const item of removedRaw) {
    const shadowed = removedEntities.some(
      kept => kept.term !== item.term && kept.term.includes(item.term) && item.kind === 'phrase'
    );
    if (!shadowed) removedEntities.push(item);
    if (removedEntities.length >= 30) break;
  }

  const addedEntities = [];
  for (const info of newTerms.values()) {
    if (info.kind === 'known_entity' || info.kind === 'marked_item') {
      if (countOccurrences(oText, info.term) === 0 && countOccurrences(nText, info.term) > 0) {
        addedEntities.push({ term: info.term, kind: info.kind, newCount: countOccurrences(nText, info.term) });
      }
    }
  }

  return {
    titleChanged,
    oldTitle,
    newTitle,
    oldHanzi: oHanzi,
    newHanzi: nHanzi,
    charDelta: nHanzi - oHanzi,
    tailChanged,
    tailSimilarity,
    oldTailPreview: oldTail.slice(-220),
    newTailPreview: newTail.slice(-220),
    removedEntities,
    addedEntities: addedEntities.slice(0, 15),
  };
}

function findTermHitsInText(text, terms, { maxHitsPerTerm = 2 } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const hits = [];
  for (const item of terms) {
    let found = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const idx = line.indexOf(item.term);
      if (idx >= 0) {
        const start = Math.max(0, idx - 26);
        const end = Math.min(line.length, idx + item.term.length + 34);
        const excerpt = (start > 0 ? '…' : '') + line.slice(start, end).trim() + (end < line.length ? '…' : '');
        hits.push({
          term: item.term,
          kind: item.kind,
          weight: item.weight,
          inTail: !!item.inTail,
          line: i + 1,
          excerpt,
        });
        found++;
        if (found >= maxHitsPerTerm) break;
      }
    }
  }
  return hits;
}

// 核心入口：扫描修改第 N 章对下游章节、大纲、台账与伏笔账本的潜在穿帮影响
export function scanDownstreamImpact(book, {
  chapterNum,
  oldText = '',
  newText = '',
  oldTitle = '',
  newTitle = '',
  window = 15,
  includeOutlines = true,
  includeLedger = true,
  includePayoffs = true,
  saveReport = false,
} = {}) {
  const bookDir = typeof book === 'string' ? book : book?.dir;
  const bookTitle = typeof book === 'string' ? path.basename(book) : (book?.title || path.basename(bookDir || ''));
  if (!bookDir || !fs.existsSync(bookDir)) {
    throw new Error('找不到书籍目录: ' + bookDir);
  }

  const chNum = Number(chapterNum);
  if (!chNum || chNum < 1) throw new Error('请指定有效的章号 chapterNum（>=1）');

  const allChapters = listBookChapters(bookDir);
  const target = allChapters.find(c => c.num === chNum);
  if (!target && !newText) {
    throw new Error(`找不到第 ${chNum} 章文件`);
  }

  const curText = newText || readSafe(target.absPath);
  const curTitle = newTitle || parseChapterTitle(target?.filename || '', curText);

  let baselineSource = 'caller';
  let baseText = oldText;
  let baseTitle = oldTitle;
  if (!baseText) {
    const resolved = resolveOldChapterBaseline(bookDir, target);
    if (!resolved.ok) {
      return { ok: false, error: resolved.reason, chapterNum: chNum, book: bookTitle };
    }
    baselineSource = resolved.source;
    baseText = resolved.oldText;
    baseTitle = baseTitle || resolved.oldTitle;
  } else if (!baseTitle) {
    baseTitle = parseChapterTitle('', baseText);
  }

  const knownNames = collectKnownEntities(bookDir);
  const diff = extractChapterChanges(baseText, curText, {
    oldTitle: baseTitle,
    newTitle: curTitle,
    knownNames,
  });

  // 降噪核心：若某词在更早章节（< chNum）已多次出现（如第1章起就常驻的主角/老友/地名），
  // 本章没再提它不等于“被删除”，过滤掉以大幅提升高危报警的信噪比（标题锚点除外）。
  const earlierChapters = allChapters.filter(c => c.num < chNum).slice(-30);
  if (earlierChapters.length && diff.removedEntities.length) {
    const earlierTexts = earlierChapters.map(c => readSafe(c.absPath));
    diff.removedEntities = diff.removedEntities.filter(item => {
      if (item.kind === 'title_anchor') return true;
      let hitChapters = 0;
      for (const et of earlierTexts) {
        if (et.includes(item.term)) {
          hitChapters++;
          if (hitChapters >= 2) return false;
        }
      }
      return true;
    });
  }

  // 1) 紧邻下一章（ch N+1）章首衔接检查
  const nextChapter = allChapters.find(c => c.num === chNum + 1);
  let bridgeAlert = null;
  if (diff.tailChanged && nextChapter) {
    const nextContent = readSafe(nextChapter.absPath);
    bridgeAlert = {
      severity: 'high',
      nextChapterNum: nextChapter.num,
      nextRelPath: nextChapter.relPath,
      tailSimilarity: diff.tailSimilarity,
      oldTailPreview: diff.oldTailPreview,
      newTailPreview: diff.newTailPreview,
      nextHeadPreview: nextContent.trim().slice(0, 260),
      message: `第 ${chNum} 章结尾发生较大变动（相似度 ${Math.round(diff.tailSimilarity * 100)}%），请立即核对第 ${nextChapter.num} 章开篇衔接！`,
    };
  }

  // 2) 下游章节扫描（N+1 .. N+window）
  const maxScan = window > 0 ? chNum + Number(window) : Infinity;
  const downstreamChapters = allChapters.filter(c => c.num > chNum && c.num <= maxScan);
  const hits = [];
  const affectedSet = new Set();

  for (const ch of downstreamChapters) {
    const body = readSafe(ch.absPath);
    const chTitle = parseChapterTitle(ch.filename, body);
    const found = findTermHitsInText(body, diff.removedEntities);
    for (const h of found) {
      const dist = ch.num - chNum;
      let severity = 'low';
      if (h.kind === 'title_anchor' || h.kind === 'known_entity' || h.kind === 'marked_item' || h.inTail) {
        severity = dist <= 3 ? 'high' : 'medium';
      } else if (dist <= 2) {
        severity = 'medium';
      }
      affectedSet.add(ch.num);
      hits.push({
        chapterNum: ch.num,
        chapterTitle: chTitle,
        relPath: ch.relPath,
        distance: dist,
        severity,
        ...h,
      });
    }
  }

  const sevOrder = { high: 0, medium: 1, low: 2 };
  hits.sort((a, b) => sevOrder[a.severity] - sevOrder[b.severity] || a.chapterNum - b.chapterNum || b.weight - a.weight);

  // 3) 扫描未定稿大纲（outlines/*.md）
  const outlineHits = [];
  if (includeOutlines) {
    const odir = path.join(bookDir, 'outlines');
    let ofiles = [];
    try { ofiles = fs.readdirSync(odir).filter(f => /\.md$/i.test(f)); } catch {}
    const highValueTerms = diff.removedEntities.filter(e => e.weight >= 7);
    for (const f of ofiles) {
      const raw = readSafe(path.join(odir, f));
      const found = findTermHitsInText(raw, highValueTerms, { maxHitsPerTerm: 2 });
      for (const h of found) {
        outlineHits.push({
          file: `outlines/${f}`,
          severity: h.kind === 'title_anchor' || h.kind === 'known_entity' ? 'high' : 'medium',
          ...h,
        });
      }
    }
  }

  // 4) 扫描连贯性台账（continuity_ledger.md）
  const ledgerHits = [];
  if (includeLedger) {
    const lraw = readSafe(path.join(bookDir, 'continuity_ledger.md'));
    if (lraw) {
      const highValueTerms = diff.removedEntities.filter(e => e.weight >= 7);
      for (const h of findTermHitsInText(lraw, highValueTerms, { maxHitsPerTerm: 2 })) {
        ledgerHits.push({ file: 'continuity_ledger.md', severity: 'medium', ...h });
      }
    }
  }

  // 5) 扫描伏笔账本（payoff_ledger.json）
  const payoffHits = [];
  if (includePayoffs) {
    const payoffs = loadPayoffLedger(bookDir);
    for (const p of payoffs) {
      if (p.state === 'paid_off' || p.state === 'abandoned') continue;
      const pText = `${p.title} ${p.description} ${p.setupExcerpt}`;
      const matchedTerms = diff.removedEntities.filter(e => pText.includes(e.term)).map(e => e.term);
      if (p.setupChapter === chNum || matchedTerms.length > 0) {
        payoffHits.push({
          id: p.id,
          title: p.title,
          setupChapter: p.setupChapter,
          expectedWindow: p.expectedWindow,
          severity: p.setupChapter === chNum ? 'high' : 'medium',
          matchedTerms,
          reason: p.setupChapter === chNum
            ? `该伏笔登记埋设于第 ${chNum} 章，本章重改后请确认埋点仍在`
            : `待回收伏笔提及了本章已移除的关键词：${matchedTerms.join('、')}`,
        });
      }
    }
  }

  const highCount = (bridgeAlert ? 1 : 0)
    + hits.filter(x => x.severity === 'high').length
    + outlineHits.filter(x => x.severity === 'high').length
    + payoffHits.filter(x => x.severity === 'high').length;
  const mediumCount = hits.filter(x => x.severity === 'medium').length
    + outlineHits.filter(x => x.severity === 'medium').length
    + ledgerHits.length
    + payoffHits.filter(x => x.severity === 'medium').length;
  const lowCount = hits.filter(x => x.severity === 'low').length;

  const summary = {
    high: highCount,
    medium: mediumCount,
    low: lowCount,
    totalHits: hits.length + outlineHits.length + ledgerHits.length + payoffHits.length + (bridgeAlert ? 1 : 0),
    affectedChapters: [...affectedSet].sort((a, b) => a - b),
    scannedDownstreamCount: downstreamChapters.length,
  };

  const report = {
    ok: true,
    book: bookTitle,
    chapterNum: chNum,
    baselineSource,
    diff,
    bridgeAlert,
    summary,
    hits: hits.slice(0, 60),
    outlineHits: outlineHits.slice(0, 30),
    ledgerHits: ledgerHits.slice(0, 20),
    payoffHits,
    generatedAt: new Date().toISOString(),
  };
  report.markdownReport = formatImpactMarkdown(report);

  if (saveReport) {
    const pad = String(chNum).padStart(3, '0');
    const studioPath = path.join(bookDir, '.studio', `impact-ch${pad}.json`);
    fs.mkdirSync(path.dirname(studioPath), { recursive: true });
    fs.writeFileSync(studioPath, JSON.stringify(report, null, 2), 'utf8');
    const revDir = path.join(bookDir, 'reviews');
    fs.mkdirSync(revDir, { recursive: true });
    const mdPath = path.join(revDir, `下游冲突扫描-第${pad}章.md`);
    fs.writeFileSync(mdPath, report.markdownReport, 'utf8');
    report.savedFiles = { json: studioPath, markdown: mdPath };
  }

  return report;
}

export function formatImpactMarkdown(r) {
  const lines = [
    `# 下游冲突扫描报告 · 《${r.book}》第 ${r.chapterNum} 章`,
    '',
    `- **基线来源**：\`${r.baselineSource}\``,
    `- **字数变化**：${r.diff.oldHanzi} → ${r.diff.newHanzi} 纯汉字（${r.diff.charDelta >= 0 ? '+' : ''}${r.diff.charDelta}）`,
    `- **标题变化**：${r.diff.titleChanged ? `「${r.diff.oldTitle}」 → 「${r.diff.newTitle}」` : `未变（${r.diff.newTitle || '无'}）`}`,
    `- **章尾钩子变化**：${r.diff.tailChanged ? `⚠️ 较大变动（相似度 ${Math.round(r.diff.tailSimilarity * 100)}%）` : `基本一致（相似度 ${Math.round(r.diff.tailSimilarity * 100)}%）`}`,
    `- **扫描范围**：后续 ${r.summary.scannedDownstreamCount} 章 + 大纲 + 台账 + 伏笔账本`,
    `- **风险统计**：🔴 高危 ${r.summary.high} ｜ 🟡 中危 ${r.summary.medium} ｜ 🟢 低危 ${r.summary.low}${r.summary.affectedChapters.length ? `（波及第 ${r.summary.affectedChapters.join('、')} 章）` : '（未发现明显穿帮引用）'}`,
    '',
  ];

  if (r.diff.removedEntities.length) {
    lines.push('## 一、本章已移除/变更的关键元素');
    lines.push(r.diff.removedEntities.slice(0, 18).map(e => `\`${e.term}\`(${e.kind}, 原${e.oldCount}次)`).join(' · '));
    lines.push('');
  }

  if (r.bridgeAlert) {
    lines.push('## 二、🔴 紧邻下章衔接预警');
    lines.push(`- ${r.bridgeAlert.message}`);
    lines.push(`- **新版第 ${r.chapterNum} 章尾**：> ${r.bridgeAlert.newTailPreview.replace(/\r?\n/g, ' ')}`);
    lines.push(`- **现有第 ${r.bridgeAlert.nextChapterNum} 章首**：> ${r.bridgeAlert.nextHeadPreview.replace(/\r?\n/g, ' ')}`);
    lines.push('');
  }

  if (r.hits.length) {
    lines.push('## 三、下游章节残留引用明细');
    for (const h of r.hits.slice(0, 35)) {
      const icon = h.severity === 'high' ? '🔴' : h.severity === 'medium' ? '🟡' : '🟢';
      lines.push(`- ${icon} **第 ${h.chapterNum} 章** \`${h.relPath}\` L${h.line} 命中已移除项 \`${h.term}\`：${h.excerpt}`);
    }
    lines.push('');
  }

  if (r.outlineHits.length) {
    lines.push('## 四、大纲待同步处');
    for (const h of r.outlineHits.slice(0, 20)) {
      lines.push(`- \`${h.file}\` L${h.line} 命中 \`${h.term}\`：${h.excerpt}`);
    }
    lines.push('');
  }

  if (r.payoffHits.length) {
    lines.push('## 五、受影响的未回收伏笔');
    for (const p of r.payoffHits) {
      lines.push(`- [${p.severity}] **${p.title}**（${p.reason}）`);
    }
    lines.push('');
  }

  if (r.ledgerHits.length) {
    lines.push('## 六、连贯性台账旧记录提醒');
    for (const h of r.ledgerHits.slice(0, 15)) {
      lines.push(`- \`${h.file}\` L${h.line} 命中 \`${h.term}\`：${h.excerpt}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

// 为模型生成最小改动 Diff 审校指令（只修穿帮，绝不整章瞎重写）
export function buildDownstreamFixPrompt(book, impactReport) {
  const title = typeof book === 'string' ? path.basename(book) : (book?.title || impactReport.book);
  const lines = [
    `你是《${title}》的连续性外科审校员。作者刚刚精修了【第 ${impactReport.chapterNum} 章】，你需要核对下游是否出现设定/道具/剧情穿帮，并只给出【最小局部 Patch 建议】。`,
    '',
    '【严守原则】',
    '1. 只针对真正与新版第 ' + impactReport.chapterNum + ' 章矛盾的句子提出修改建议；如果下游引用仍然说得通，标明「无需修改」。',
    '2. 绝对不要整章重写，每条建议必须给出：目标文件、原文摘录（原封不动）、建议替换为、修改依据。',
    '',
    impactReport.markdownReport,
  ];
  return lines.join('\n');
}
