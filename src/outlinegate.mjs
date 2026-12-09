// 大纲前置硬闸（outlinegate.mjs）
// 根因（2026-12-08 《武松》卷08复盘）：
//   大纲分章条目里若动辄用「政和七年八月十四清晨……」「九月二十八日……」起手，
//   或者把书级禁用穿越词写进细纲，下游写手必然照抄成编年体日记腔或把穿越词带进正文。
//   写正文之前先过一遍大纲闸，把 80% 的重复错误掐死在动笔之前。

import fs from 'node:fs';
import path from 'node:path';

const OUTLINE_DIARY_LEAD_RE = /^(?:(?:政和|宣和|崇宁|大观)[一二三四五六七八九十]+年|[正二三四五六七八九十冬腊]月(?:初[一二三四五六七八九十]|十[一二三四五六七八九]|廿[一二三四五六七八九]|二十[一二三四五六七八九]?|三十|[上中下]旬)|(?:次日|翌日|是夜|当夜|次晨|转眼到了|转眼步入)|[子丑寅卯辰巳午未申酉戌亥]时(?:正|初|[一二三四]刻|末))/;

export function parseOutlineBeats(mdText) {
  const beats = [];
  const lines = String(mdText || '').split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    // 匹配形如：- **241《标题》**：正文...  或  - **第241章 标题**：正文...
    const m = line.match(/^[-*]\s*\*\*(?:第\s*)?(\d{1,4})(?:章)?[\s_：:]*[《「]?([^》」*]+)[》」]?\*\*\s*[：:]\s*(.+)$/);
    if (m) {
      beats.push({
        line: i + 1,
        num: parseInt(m[1], 10),
        title: m[2].trim(),
        summary: m[3].trim(),
      });
    }
  }
  return beats;
}

export function auditOutline(mdText, { banned = [], expectCount = 0 } = {}) {
  const beats = parseOutlineBeats(mdText);
  const problems = [];
  const warnings = [];

  if (!beats.length) {
    problems.push('未解析到任何分章条目（标准格式：`- **241《章名》**：剧情冲突……`）');
    return { ok: false, beats: [], problems, warnings };
  }

  // 1. 章号连续性与重号检查
  const seenNums = new Set();
  const dupNums = [];
  for (const b of beats) {
    if (seenNums.has(b.num)) dupNums.push(b.num);
    seenNums.add(b.num);
  }
  if (dupNums.length) {
    problems.push(`大纲存在重复章号：第 ${[...new Set(dupNums)].join('、')} 章`);
  }
  const sortedNums = [...seenNums].sort((a, b) => a - b);
  const gaps = [];
  for (let i = 1; i < sortedNums.length; i++) {
    if (sortedNums[i] !== sortedNums[i - 1] + 1) {
      gaps.push(`${sortedNums[i - 1]}→${sortedNums[i]}`);
    }
  }
  if (gaps.length) {
    problems.push(`大纲章号存在断号：${gaps.join('、')}`);
  }
  if (expectCount > 0 && beats.length !== expectCount) {
    warnings.push(`大纲共 ${beats.length} 章，与预期 ${expectCount} 章不一致`);
  }

  // 2. 分章条目首句日记时间戳污染检查（核心防复发！）
  const diaryBeats = [];
  for (const b of beats) {
    if (OUTLINE_DIARY_LEAD_RE.test(b.summary)) {
      diaryBeats.push(`第${b.num}章(${b.summary.slice(0, 14)})`);
    }
  }
  if (diaryBeats.length) {
    problems.push(`大纲分章首句含日记时间戳 ${diaryBeats.length} 处（会污染下游写手写出编年体日记）：${diaryBeats.slice(0, 5).join('、')}`);
  }

  // 3. 标题查重与句式雷同检查
  const seenTitles = new Map();
  const dupTitles = [];
  for (const b of beats) {
    if (seenTitles.has(b.title)) dupTitles.push(`第${seenTitles.get(b.num)}/${b.num}章「${b.title}」`);
    seenTitles.set(b.title, b.num);
  }
  if (dupTitles.length) {
    problems.push(`大纲存在重名章节：${dupTitles.join('、')}`);
  }

  // 4. 书级禁用穿越词检查（剔除「绝对禁词」说明行，仅扫描分章剧情）
  const banList = (Array.isArray(banned) ? banned : [])
    .map(x => (typeof x === 'string' ? x : x?.word))
    .filter(Boolean);
  const banHits = [];
  for (const b of beats) {
    const combined = `${b.title} ${b.summary}`;
    for (const w of banList) {
      if (combined.includes(w)) {
        banHits.push(`第${b.num}章「${w}」`);
      }
    }
  }
  if (banHits.length) {
    problems.push(`大纲分章混入书级禁用词 ${banHits.length} 处：${banHits.slice(0, 8).join('、')}`);
  }

  return {
    ok: problems.length === 0,
    count: beats.length,
    range: sortedNums.length ? [sortedNums[0], sortedNums[sortedNums.length - 1]] : null,
    diaryBeats,
    banHits,
    problems,
    warnings,
  };
}

export function auditOutlineFile(bookDir, outlinePath, opts = {}) {
  const fullPath = path.isAbsolute(outlinePath) ? outlinePath : path.join(bookDir, outlinePath);
  const mdText = fs.readFileSync(fullPath, 'utf8');
  let banned = opts.banned || [];
  if (!banned.length && bookDir) {
    try {
      const gate = JSON.parse(fs.readFileSync(path.join(bookDir, 'gate.json'), 'utf8'));
      if (Array.isArray(gate?.banned)) banned = gate.banned;
    } catch {}
  }
  return auditOutline(mdText, { ...opts, banned });
}
