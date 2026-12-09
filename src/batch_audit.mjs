#!/usr/bin/env node
// 写作系统 V2 独立质检入口：大纲前置闸 + 批次多样性与跨章接缝闸
// 用法：
//   node src/batch_audit.mjs "<bookDir>" --outline outlines/卷09分章大纲.md [--expect 30]
//   node src/batch_audit.mjs "<bookDir>" --vol 卷09
//   node src/batch_audit.mjs "<bookDir>" --range 241-270

import path from 'node:path';
import { auditOutlineFile } from './outlinegate.mjs';
import { batchDiversityGate } from './batchgate.mjs';

const args = process.argv.slice(2);
const bookDir = args[0];
if (!bookDir || bookDir.startsWith('--')) {
  console.error('用法: node src/batch_audit.mjs <bookDir> [--outline <path> --expect 30] [--vol 卷09] [--range 241-270]');
  process.exit(2);
}

const getFlag = (name) => {
  const i = args.indexOf('--' + name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : '';
};

const outlinePath = getFlag('outline');
const vol = getFlag('vol');
const rangeStr = getFlag('range');
const expectCount = Number(getFlag('expect') || 0);

let hasError = false;

if (outlinePath) {
  const r = auditOutlineFile(bookDir, outlinePath, { expectCount });
  console.log(`\n=== OUTLINE GATE: ${path.basename(outlinePath)} (${r.count} chapters, ${r.ok ? 'PASS' : 'FAIL'}) ===`);
  if (r.warnings.length) for (const w of r.warnings) console.log('  [WARN]', w);
  if (r.problems.length) {
    for (const p of r.problems) console.log('  [FAIL]', p);
    hasError = true;
  } else {
    console.log('  ✅ 0 处日记时间戳污染，0 处书级禁用词，章号严格连续，标题零重复');
  }
}

if (vol || rangeStr) {
  let from = 1, to = 999999;
  if (rangeStr) {
    const [a, b] = rangeStr.split('-').map(Number);
    from = a; to = b;
  }
  const r = batchDiversityGate(bookDir, from, to, ({ level, msg }) => console.log(`[${level}] ${msg}`), { vol });
  if (!r.ok) hasError = true;
}

process.exit(hasError ? 1 : 0);
