// 无状态分章写作：每批用一个【全新的无头进程】（codex exec / claude -p / gemini -p）写作，
// 写完即弃会话——彻底消除长驻 TUI 会话"每发一次继续就重放全部历史"的平方级 token 消耗。
//
// 质量保障：每批的上下文不是靠会话记忆，而是由 contextpack.buildBatchPack 把
// 设定/本卷大纲/台账/上一章结尾/章名表精准重喂（见该文件注释）。模型仍用文件工具
// 自行落盘、查重、更新台账、自检——现有的全部质量机制原样保留，只是换了驱动方式。
//
// 与长驻模式的关系：这是一个【可开关的并行模式】，不改动 writer.mjs / autopilot.mjs。

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { getModel, detectModel, resolveBin, trustAgyWorkspace } from './models.mjs';
import { planCliInvocation, prepareCliInvocation, looksNetworkFailure, getNetMode, rememberNetMode } from './planner.mjs';
import { proxyUrl } from './unterm.mjs';
import { buildBatchPack } from './contextpack.mjs';
import { bookStats, getBook, participationOf } from './books.mjs';
import { gitSnapshot, refreshContext } from './scaffold.mjs';
import { reviewOutline, parseReviewItems, planNetMode } from './editor.mjs';   // 卷边界大纲审稿门复用长驻那套主编无头审稿
import { setPending, takeResume } from './pending.mjs';   // 参与模式：卷口挂起等用户逐条挑 / 用户拍板后恢复
import { deslopRange } from './deslop.mjs';   // 写后强制排版矫正闸：治「……」雪球+逐句换行，断掉自我模仿的滚雪球
import { syncChapterIndex } from './afterbatch.mjs';   // 写后自动补齐 chapter_index.md 漏登章节
import { pacingGate } from './pacing.mjs';   // 写后节奏闸：治章长超标/事务流程当主线/量级不换挡/章末假钩子
import { runwayEnough } from './cadence.mjs';   // 写作总闸：番茄排期够了就不再续写
import { scanRegister, scanRhythm } from './chapgate.mjs';   // 口语密度闸
import { oralMode } from './oralgate.mjs';   // 口语闸书级设置：off / report / fix
import { inspect as inspectLedger, needsSeed, ensureStructure, seedInstruction, snapshotGate } from './ledgersnap.mjs';   // 台账当前态快照：治「每批喂的是开篇旧账」

function killTree(cp) {
  if (!cp || !cp.pid) return;
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/T', '/F', '/PID', String(cp.pid)], { stdio: 'ignore', windowsHide: true }); return; } catch {}
  }
  try { cp.kill('SIGTERM'); } catch {}
}

function spawnHeadlessOnce(model, prompt, { cwd, cfg, timeoutMs = 900000, onChunk, netMode }) {
  const m = getModel(model);
  if (!m) return Promise.reject(new Error('未知模型：' + model));
  const env = { ...process.env };
  const proxyKeys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  const px = proxyUrl();
  // 除了"明确用代理且有地址"，一律显式清掉代理变量——父进程可能带着遗留系统代理，
  // 不删就是继续走它（qoder 撞死代理 ECONNREFUSED 的根因之一）。
  if (netMode === 'proxy' && px) for (const k of proxyKeys) env[k] = px;
  else for (const k of proxyKeys) delete env[k];
  return new Promise((resolve) => {
    let out = '', err = '', killed = false, done = false;
    const bin = resolveBin(model) || m.bin;
    const { args, viaStdin, useShell, cleanup } = prepareCliInvocation(model, prompt, bin, { cwd, cfg });
    const finish = (res) => { if (done) return; done = true; clearTimeout(timer); cleanup(); resolve(res); };
    const child = spawn(bin, args, {
      cwd, env, shell: useShell, windowsHide: true,
      stdio: [viaStdin ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const timer = setTimeout(() => {
      killed = true;
      killTree(child);
      finish({ ok: false, code: -1, out, err: err + '\n[timeout]', killed: true });
    }, timeoutMs);
    if (viaStdin && child.stdin) { try { child.stdin.write(prompt); child.stdin.end(); } catch {} }
    child.stdout && child.stdout.on('data', d => { const s = d.toString(); out += s; if (onChunk) try { onChunk(s); } catch {} });
    child.stderr && child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', e => finish({ ok: false, out, err: err + '\n' + e.message, killed }));
    child.on('close', code => finish({ ok: code === 0 && !killed, code, out, err, killed }));
  });
}

// 各模型"无头 + 自动批准文件读写"的参数。
// 参数摆法统一走 planner.prepareCliInvocation（三条无头路径共用一份，别各写各的）。

// 异步跑一次无头模型（不阻塞事件循环）。cwd = 书目录（模型据此读写本书文件）。
async function runHeadless(model, prompt, { cwd, cfg, timeoutMs = 900000, onChunk }) {
  if (model === 'agy' && cwd) { try { trustAgyWorkspace(cwd); } catch {} }
  // planNetMode 返回 { proxyOn, mayFlip }；以前这里解构成 first/second，两个都是 undefined，
  // 等于 proxy 环境既不清也不设（父进程遗留代理原样继承）。
  const plan = planNetMode(model, cfg, getNetMode);
  const first = plan.proxyOn ? 'proxy' : 'direct';
  const second = plan.mayFlip ? (plan.proxyOn ? 'direct' : 'proxy') : null;
  const r1 = await spawnHeadlessOnce(model, prompt, { cwd, cfg, timeoutMs, onChunk, netMode: first });
  if (r1.ok) { rememberNetMode(model, first); return r1; }
  if (second && !r1.killed && looksNetworkFailure((r1.out || '') + '\n' + (r1.err || ''))) {
    const r2 = await spawnHeadlessOnce(model, prompt, { cwd, cfg, timeoutMs, onChunk, netMode: second });
    if (r2.ok) rememberNetMode(model, second);
    return r2;
  }
  return r1;
}

// 自纠进度心跳。
// 由来（2026-10-02《重生岳雷》379–381）：节奏闸退回自纠是一次无头调用，最长 15 分钟，
// 期间日志一个字都没有——界面最后一行停在「⛔ 节奏闸未过 → 本批退回作者就地自纠」，
// 作者看到的是"自己检查自己不通过，但没有下一步"，以为写到一半停了。其实进程在跑、正在改 379/380。
// 所以：开始报一句（改哪些、最长多久），之后每 30 秒报一次（用了多久、哪几个文件已被改过），结束再报一句。
// 判"改没改"只看 mtime，不读内容——心跳要便宜，不能拖慢自纠本身。
function chapterFilesInRange(bookDir, from, to) {
  const out = [];
  const cdir = path.join(bookDir, 'chapters');
  let vols = [];
  try { vols = fs.readdirSync(cdir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch {}
  for (const v of vols) {
    let files = [];
    try { files = fs.readdirSync(path.join(cdir, v)); } catch {}
    for (const f of files) {
      const m = f.match(/^(\d+).*\.txt$/i);
      if (!m) continue;
      const num = parseInt(m[1], 10);
      if (num >= from && num <= to) out.push({ label: `第${num}章`, fp: path.join(cdir, v, f) });
    }
  }
  return out;
}

function fmtSecs(s) { return s >= 60 ? `${Math.floor(s / 60)}分${s % 60}秒` : `${s}秒`; }

function watchFix(targets, label, onLog, { timeoutMs = 900000, everyMs = 30000 } = {}) {
  const t0 = Date.now();
  const base = targets.map(t => { let m = 0; try { m = fs.statSync(t.fp).mtimeMs; } catch {} return { ...t, m }; });
  const changed = () => base.filter(t => { try { return fs.statSync(t.fp).mtimeMs > t.m; } catch { return false; } }).map(t => t.label);
  onLog({ level: 'act', msg: `🔧 ${label}开始：要改 ${base.map(t => t.label).join('、') || '（无文件）'}，最长 ${Math.round(timeoutMs / 60000)} 分钟，每 ${Math.round(everyMs / 1000)} 秒报一次进度` });
  const tick = setInterval(() => {
    const c = changed();
    onLog({ level: 'info', msg: `⏳ ${label}中…已用 ${fmtSecs(Math.round((Date.now() - t0) / 1000))}${c.length ? `，已改：${c.join('、')}` : '，还没动到文件'}` });
  }, everyMs);
  return (r) => {
    clearInterval(tick);
    const c = changed();
    const secs = Math.round((Date.now() - t0) / 1000);
    const why = r?.killed ? '（超时被中止）' : (r && r.ok === false ? '（模型进程异常退出）' : '');
    onLog(c.length
      ? { level: 'act', msg: `🔧 ${label}结束${why}：用时 ${fmtSecs(secs)}，改了 ${c.join('、')}` }
      : { level: 'warn', msg: `🔧 ${label}结束${why}：用时 ${fmtSecs(secs)}，但一个文件都没改` });
    return { secs, changed: c };
  };
}

// 闸复检仍未过时，把还剩什么问题说出来，别只说一句"仍未过"。
function issueBrief(g) {
  const list = Array.isArray(g?.issues) ? g.issues : [];
  const bad = list.filter(i => !i.level || i.level === 'error');
  const pick = (bad.length ? bad : list).slice(0, 2).map(i => String(i.msg || i.text || i.kind || '').replace(/\s+/g, ' ').slice(0, 80)).filter(Boolean);
  return pick.length ? pick.join('；') : '';
}

// 🗣 口语密度闸：量本批每章的口语标记密度、单个口语词次数、叙述长句占比。
// 由来（2026-10-02 → 10-07《国术》）：无状态写作从不量口语，连续四批写出来都是 4–12/千字的书面腔、
// 叙述句十来个字一断，每次都得事后人工再跑一轮改写。只对在 standards.oral 里配了阈值的书生效——
// 各书口语表/阈值不同（见 chapgate 的 ORAL_MARKER_SETS 与 skill 第五节），不配就不拦。
function registerIssues(bookDir, from, to, oral) {
  const out = [];
  for (const f of chapterFilesInRange(bookDir, from, to)) {
    let t = '';
    try { t = fs.readFileSync(f.fp, 'utf8'); } catch { continue; }
    const r = scanRegister(t, { minPerK: oral.minPerK, oralSet: oral.oralSet, markers: oral.markers });
    const h = scanRhythm(t);
    const maxPer = oral.maxPerWord || 0;
    const overused = maxPer > 0
      ? (r.found || []).map(s => s.match(/^(.*)×(\d+)$/)).filter(m => m && Number(m[2]) > maxPer).map(m => `${m[1]}×${m[2]}`)
      : [];
    const bits = [];
    if (r.perK < oral.minPerK) bits.push(`口语 ${r.perK}/千字（要 ≥${oral.minPerK}）`);
    if (h.longSentRatio != null && h.longSentRatio < 0.2 && h.longSentRatio > 0) bits.push(`叙述长句只占 ${Math.round(h.longSentRatio * 100)}%（要 ≥20%）`);
    if (r.meanSent > 22) bits.push(`均句 ${r.meanSent} 字（要 ≤22）`);
    if (overused.length) bits.push(`口语词用太多：${overused.join('、')}（每词 ≤${maxPer}）`);
    if (bits.length) out.push({ label: f.label, file: path.basename(f.fp), bits });
  }
  return out;
}

function buildRegisterFixInstruction(issues, oral) {
  return [
    '【口语密度闸未过 · 只改语言，不改情节】下面几章读起来是书面腔/短句节拍器，请就地改写这几章的文字：',
    ...issues.map(i => `- ${i.file}：${i.bits.join('；')}`),
    '',
    '改法（硬性）：',
    `1. 每章口语标记达到 ${oral.minPerK}/千字以上即可，不要往上堆；同一个口语词每章最多 ${oral.maxPerWord || 2} 次，换着说；不许造「底下头」「脸上头」这类不存在的词。`,
    '2. 口语主要靠句法和对白来：短分句、省主语、人物各说各的腔；不要往叙述里硬塞口语词。',
    '3. 把碎句并成逗号连缀的流水句，让叙述里 >25 字的长句占到两成以上，同时保留一部分短句；均句长 ≤22。',
    '4. "不是X，是Y"每章最多 1 处；"跟……似的"每章最多 2 处；不写工整对仗的金句，不让旁白替主角喝彩。',
    '5. 情节、人名、数字、章名、系统面板原文一个都不许改；不加新场景；每章字数大致不变（仍 >3000 字）。',
    '6. 批量替换之后逐处回读句子。改完不用写新章。',
  ].join('\n');
}

// 跨卷自愈指令：模型在卷边界因"该卷无章级大纲"而停下（输出【大纲待审：卷NN】）时，
// 授权它在无状态快速模式下【先补该卷章级大纲、再直接接着写】，不要停下等人工审稿。
function buildBoundaryRetryPrompt(book, pack, scope, reviewed = false) {
  const { nextNum, lastNum } = pack.meta;
  const reviewLine = reviewed
    ? `0. 【先过大纲审稿门】主编已审本卷分章大纲，意见在 reviews/大纲审稿-${scope}.md：先打开它，按其中【硬伤】逐条修订 outlines/ 里本卷的分章大纲并保存，再做下面的步骤。\n`
    : '';
  return pack.prompt + `\n\n## 补充授权（卷边界自愈）\n` +
    `检测到你认为需要先补「${scope}」的章级大纲才能继续——对。请在【本次调用内】一次做完：\n` +
    reviewLine +
    `1. ${reviewed ? '据修订后的大纲，确保' : '先在 outlines/ 下把'}该卷的【章级分章大纲】${reviewed ? '完整覆盖' : '补好（逐章 beat：核心事件/冲突、推进了什么、章末钩子；并标出本卷伏笔布点 埋设→回收章号），覆盖'}到至少第 ${String(lastNum).padStart(3, '0')} 章。\n` +
    `2. 然后【不要停下、不要输出任何待审哨兵】，直接接着写第 ${String(nextNum).padStart(3, '0')}–${String(lastNum).padStart(3, '0')} 章正文并落盘、更新索引与台账、自检。\n` +
    `（${reviewed ? '大纲审稿已在本轮前置完成' : '无状态模式下大纲审稿改为事后人工复检'}，此刻请连贯地把大纲改好并把正文写出来。）`;
}

// 台账当前态快照的【一次性迁移 + 首次合成】。只在老书（台账无快照结构）第一次跑无状态写作时发生。
//
// 为什么要在这里做，而不是让 ensureStructure 自己在每批前静默跑：
// 纯代码迁移只能把原文降为历史区、顶部插一个【空骨架】——空快照喂进上下文比喂尾部 8000 字符更糟。
// 所以迁移必须和"把当前态从历史区收出来"绑成一步，且这一步只有模型做得了。
// 失败就整个回滚到原文件，退回 contextpack 的取尾部兜底——绝不留一个空快照在那儿祸害后面每一批。
export async function prepareLedger({ book, model, cfg, onLog = () => {} }) {
  const maxCh = bookStats(book).maxChapter || 0;
  const ins = inspectLedger(book.dir);
  const need = needsSeed(book.dir, maxCh);
  if (!need.need) return { ok: true, skipped: true };

  onLog({
    level: 'act',
    msg: `📌 台账迁移：本书台账 ${(ins.bytes / 1024).toFixed(0)}KB，` +
      (need.why === 'no-structure'
        ? `没有当前态快照，此前每批只喂得进前 ${(ins.fedRatio * 100).toFixed(1)}%（=开篇时的旧账）`
        : `快照结构在但内容是空的（${ins.snapshotChars} 字符 / 实质 ${ins.substance} 字），此前每批喂进去的等于一张空表`) +
      '。正在合成快照…',
  });

  const lp = path.join(book.dir, 'continuity_ledger.md');
  const bak = lp + '.premigrate.bak';
  try { fs.copyFileSync(lp, bak); } catch (e) { onLog({ level: 'warn', msg: '台账备份失败，放弃迁移（不阻断写作）：' + e.message }); return { ok: false }; }

  ensureStructure(book.dir, book, { roster: book.planMode === 'freehand' });
  await runHeadless(model, seedInstruction(book, maxCh), {
    cwd: book.dir, cfg, timeoutMs: cfg?.stateless?.batchTimeoutMs || 900000,
  });

  const after = inspectLedger(book.dir);
  if (!needsSeed(book.dir, maxCh).need) {
    onLog({
      level: 'act',
      msg: `📌 快照已建立：${after.snapshotChars} 字符、覆盖到第 ${after.progress > 0 ? after.progress : maxCh} 章` +
        `——从这批起喂的是当前态，不再是开篇旧账（原文一字未删，都在历史区）`,
    });
    return { ok: true, seeded: true };
  }

  try { fs.copyFileSync(bak, lp); } catch {}
  onLog({ level: 'warn', msg: '📌 快照合成失败 → 已还原台账原文，本轮退回「喂台账尾部」兜底（不阻断写作）' });
  return { ok: false };
}

// 写一批（count 章）。dryRun 时只组装并返回上下文包，不调模型、不写文件。
export async function writeBatchStateless({ book, model, cfg, count = 3, dryRun = false, onLog = () => {}, mode = 'continue' }) {
  const pack = buildBatchPack(book, { count, mode });
  if (dryRun) return { dryRun: true, ...pack };

  const before = bookStats(book);
  onLog({ level: 'act', msg: `无状态写作：第 ${pack.meta.nextNum}–${pack.meta.lastNum} 章（${count} 章）｜上下文包 ≈${(pack.sizes.promptChars / 1000).toFixed(1)}K 字 / ≈${pack.sizes.estTokens} tokens` });

  const timeoutMs = cfg?.stateless?.batchTimeoutMs || 900000;
  const t0 = Date.now();
  let r = await runHeadless(model, pack.prompt, { cwd: book.dir, cfg, timeoutMs });
  let after = bookStats(book);
  let grew = (after.chapters || 0) - (before.chapters || 0);

  // 卷边界：模型输出【大纲待审：卷NN】而没写章 → 先过【大纲审稿门】(默认开)：主编审该卷分章大纲，
  // 再授权模型按审稿意见改大纲并续写。关掉审稿门(outlineReview:false)则退回"补大纲直接写"的自愈。
  const m = (r.out + '\n' + r.err).match(/【大纲待审[:：]\s*([^】\n]+)】/);
  if (grew <= 0 && m) {
    const scope = m[1].trim();
    const resumeRevise = takeResume(book.slug);       // 用户已就本卷大纲拍板的修订指令(若有)
    const level = participationOf(book);
    if (resumeRevise) {
      // 用户逐条挑完 → 按其意见改本卷大纲再续写
      onLog({ level: 'act', msg: `卷边界【${scope}】：按你选定的意见改大纲后续写…` });
      r = await runHeadless(model, resumeRevise + ' 改完据修订后的大纲继续把本批正文写出来。', { cwd: book.dir, cfg, timeoutMs });
      after = bookStats(book); grew = (after.chapters || 0) - (before.chapters || 0);
    } else if (level !== 'auto' && cfg?.stateless?.outlineReview !== false) {
      // 参与模式(卷口把关/盯着写)：主编审该卷大纲 → 拆成分条 → 挂起等你逐条挑，本轮停下
      onLog({ level: 'act', msg: `卷边界【${scope}】：主编审该卷分章大纲，拆条待你定…` });
      let items = [];
      try {
        const rv = await reviewOutline({ book, scope, cfg, authorModel: model, onLog: (e) => onLog({ ...e, source: 'editor' }) });
        items = rv.passthrough ? [] : parseReviewItems(rv.critique);
        if (items.length) {
          setPending(book.slug, { kind: 'outline', scope, file: rv.file, critique: (rv.critique || '').slice(0, 6000), items });
          onLog({ level: 'act', source: 'editor', kind: 'pending-review', scope, file: String(rv.file || '').split(/[\\/]/).pop(), msg: `⏸ 主编审稿：${items.length} 条意见待你逐条挑（${scope}）——选完自动接着写` });
          return { ok: true, wrote: 0, paused: true, scope };
        }
      } catch (e) { onLog({ level: 'warn', msg: '大纲审稿失败（放行不阻断）：' + e.message }); }
      // 审稿无有效分条 → 不阻断，自愈续写
      r = await runHeadless(model, buildBoundaryRetryPrompt(book, pack, scope, false), { cwd: book.dir, cfg, timeoutMs });
      after = bookStats(book); grew = (after.chapters || 0) - (before.chapters || 0);
    } else {
      // 放手写(auto)：主编自动审稿 + 直接续写，不打扰
      let reviewed = false;
      if (cfg?.stateless?.outlineReview !== false) {
        onLog({ level: 'act', msg: `卷边界【${scope}】：先过大纲审稿门——主编审该卷分章大纲…` });
        try { await reviewOutline({ book, scope, cfg, authorModel: model, onLog: (e) => onLog({ ...e, source: 'editor' }) }); reviewed = true; }
        catch (e) { onLog({ level: 'warn', msg: '大纲审稿失败（放行不阻断）：' + e.message }); }
      }
      onLog({ level: 'info', msg: `卷边界【${scope}】：${reviewed ? '按审稿意见改大纲后' : '补大纲后'}直接续写…` });
      r = await runHeadless(model, buildBoundaryRetryPrompt(book, pack, scope, reviewed), { cwd: book.dir, cfg, timeoutMs });
      after = bookStats(book); grew = (after.chapters || 0) - (before.chapters || 0);
    }
  }

  const secs = Math.round((Date.now() - t0) / 1000);
  if (grew <= 0) {
    const tail = (r.err || r.out || '').slice(-300);
    onLog({ level: 'warn', msg: `本批未见新章（${secs}s${r.killed ? '，超时被中止' : ''}）。模型输出尾部：${tail}` });
    return { ok: false, wrote: 0, secs, before, after, raw: r };
  }
  // 🧹写后强制矫正闸：对本批新章跑确定性排版矫正（删「……」tic、合并逐句换行）。
  // 关键——这一步在【下一批把本章当上下文喂回去之前】跑，病章清干净后模型看到的范文永远干净，
  // 从根上断掉「读自己上一章→放大 tic→滚雪球」的循环。矫正只改排版不丢字，对已干净章近似幂等。
  try {
    const dr = deslopRange(book.dir, (before.maxChapter || 0) + 1, after.maxChapter || 0, onLog);
    if (dr.touched) onLog({ level: 'act', msg: `🧹 排版矫正闸：本批 ${dr.touched}/${dr.files} 章已矫正（防「……」雪球）` });
  } catch (e) { onLog({ level: 'warn', msg: '排版矫正闸异常（不阻断）：' + (e.message || e) }); }
  try { syncChapterIndex(book.dir, onLog); } catch {}

  // ⏱ 写后节奏闸：排版能用代码直接改（deslop），节奏不能——拆章要起章名、补爽点要写情节，只有作者自己动笔。
  // 所以这里只量指标，量出事故就【当批退回自纠】：趁本批还没变成下一批的上下文，先把病章改干净，
  // 否则模型下一批照着自己上一批的流水账继续写，跟当初「……」雪球一个滚法。只自纠一轮，避免死循环。
  if (cfg?.pacing?.enabled !== false) {
    try {
      const std = { ...(book.standards || {}), hardMax: cfg?.pacing?.hardMax || 6000 };
      const from = (before.maxChapter || 0) + 1;
      const g = pacingGate(book.dir, from, after.maxChapter || 0, onLog, { std, warnAlso: cfg?.pacing?.strict === true });
      if (g.instruction) {
        onLog({ level: 'act', msg: '⛔ 节奏闸未过 → 本批退回作者就地自纠（不写新章）' });
        const fixMs = cfg?.stateless?.batchTimeoutMs || 900000;
        const done = watchFix(chapterFilesInRange(book.dir, from, after.maxChapter || 0), '节奏自纠', onLog, { timeoutMs: fixMs });
        const fr = await runHeadless(model, g.instruction, { cwd: book.dir, cfg, timeoutMs: fixMs });
        done(fr);
        after = bookStats(book); grew = (after.chapters || 0) - (before.chapters || 0);
        onLog({ level: 'info', msg: '🔁 节奏闸复检中…' });
        const g2 = pacingGate(book.dir, from, after.maxChapter || 0, onLog, { std, report: false });
        const left = g2.instruction ? issueBrief(g2) : '';
        onLog(g2.instruction
          ? { level: 'warn', msg: `节奏闸复检仍未过${left ? '（剩：' + left + '）' : ''} → 放行本批，接着写下一批（请人工留意，详见 reviews/节奏体检）` }
          : { level: 'act', msg: '✅ 节奏闸复检通过 → 接着写下一批' });
      }
    } catch (e) { onLog({ level: 'warn', msg: '节奏闸异常（不阻断）：' + (e.message || e) }); }
  }

  // 🗣 写后口语密度闸（只对 standards.oral 配了 minPerK 的书）：不过就当批退回改语言，只自纠一轮。
  const oral = book.standards?.oral;
  const oMode = oralMode(oral);
  if (oMode !== 'off' && (after.maxChapter || 0) >= (before.maxChapter || 0) + 1) {
    try {
      const from = (before.maxChapter || 0) + 1, to = after.maxChapter || 0;
      const issues = registerIssues(book.dir, from, to, oral);
      if (issues.length && oMode === 'report') {
        onLog({ level: 'warn', msg: `🗣 口语提醒（只提醒不改）：${issues.map(i => `${i.label}（${i.bits.join('；')}）`).join('，')}` });
      } else if (issues.length) {
        onLog({ level: 'warn', msg: `🗣 口语密度闸未过：${issues.map(i => `${i.label}（${i.bits.join('；')}）`).join('，')}` });
        const fixMs = cfg?.stateless?.batchTimeoutMs || 900000;
        const done = watchFix(chapterFilesInRange(book.dir, from, to), '口语自纠', onLog, { timeoutMs: fixMs });
        done(await runHeadless(model, buildRegisterFixInstruction(issues, oral), { cwd: book.dir, cfg, timeoutMs: fixMs }));
        const left = registerIssues(book.dir, from, to, oral);
        onLog(left.length
          ? { level: 'warn', msg: `🗣 口语复检仍有 ${left.length} 章未过（${left.map(i => i.label + '：' + i.bits.join('；')).join('，')}）→ 放行本批，请人工留意` }
          : { level: 'act', msg: '🗣 口语复检通过' });
      } else {
        onLog({ level: 'info', msg: `🗣 口语密度闸通过（≥${oral.minPerK}/千字）` });
      }
    } catch (e) { onLog({ level: 'warn', msg: '口语密度闸异常（不阻断）：' + (e.message || e) }); }
  }

  // 📌 写后快照闸：台账顶部的「当前态快照」是下一批唯一读得到的状态，它一过期，后面每章都在照旧账写。
  // 提示词已要求模型就地改写快照，但"要求"从来不等于"做到"——deslop 与 pacing 已经证过两回。
  // 所以这里用代码查一个【可校验的锚点】：快照里的进度章号必须追上实际最高章号，且快照不能是空骨架。
  // 没追上 = 这一批没更新快照 → 趁它还没变成下一批的上下文，当批退回让作者补，只自纠一轮。
  try {
    const g = snapshotGate(book.dir, after.maxChapter || 0, onLog, { book });
    if (g.instruction) {
      onLog({ level: 'act', msg: '📌 快照闸未过 → 退回作者就地刷新台账快照（不写新章）' });
      const done = watchFix([{ label: '台账 continuity_ledger.md', fp: path.join(book.dir, 'continuity_ledger.md') }], '快照自纠', onLog, { timeoutMs });
      done(await runHeadless(model, g.instruction, { cwd: book.dir, cfg, timeoutMs }));
      const g2 = snapshotGate(book.dir, after.maxChapter || 0, () => {}, { book });
      onLog(g2.ok
        ? { level: 'act', msg: '📌 快照闸复检通过' }
        : { level: 'warn', msg: `📌 快照闸复检仍未过（${g2.why || g2.reason}）→ 放行本批，下一批可能读到过期快照，请人工留意` });
    }
  } catch (e) { onLog({ level: 'warn', msg: '快照闸异常（不阻断）：' + (e.message || e) }); }

  onLog({ level: 'act', msg: `本批完成：新增 ${grew} 章（最高章号 ${before.maxChapter}→${after.maxChapter}），用时 ${secs}s` });
  return { ok: true, wrote: grew, maxFrom: before.maxChapter, maxTo: after.maxChapter, secs, before, after };
}

// 批间"全文逻辑自检"：一次全新无头调用，让模型读 bible/大纲/index/台账+抽查关键章核查全书一致性并就地修硬伤。
// 复用长驻模式的 fullCheckText（行为对齐），只是改由独立进程跑。
async function runCheckStateless({ book, model, cfg, onLog }) {
  const text = cfg?.autopilot?.fullCheckText
    || '现在做一次【全文逻辑自检】：通读 novel_bible.md、全部 outlines/、chapter_index.md 与 continuity_ledger.md，抽查关键章节，核查时间线/人设/设定/伏笔回收/前后矛盾，把发现按【硬伤/隐患/待办】写入 reviews/，就地修正硬伤并更新台账。';
  onLog({ level: 'act', msg: '批间【全文逻辑自检】（独立进程，读台账/大纲核查全书一致性）…' });
  const t0 = Date.now();
  const r = await runHeadless(model, text, { cwd: book.dir, cfg, timeoutMs: cfg?.stateless?.batchTimeoutMs || 900000 });
  onLog({ level: r.ok ? 'info' : 'warn', msg: `全文逻辑自检完成（${Math.round((Date.now() - t0) / 1000)}s）` });
}

// 连续写。batches=固定批数；untilTarget=true 则一直写到"目标章数/被停止"。
// control={stopped} 批间检查实现优雅停止；onReachedTarget 在写满目标章数时触发（自动发布挂这）。
// checkEvery 每 N 批插一次全文逻辑自检（默认取 cfg.stateless.checkEvery）。
export async function runStateless({
  book, model, cfg, batches = 1, batchSize, dryRun = false, onLog = () => {},
  snapshot = true, control = null, untilTarget = false, checkEvery = null, onReachedTarget = null,
  ignoreRunway = false,
}) {
  const m = getModel(model);
  if (!m) throw new Error('未知模型：' + model);
  if (!dryRun) {
    const det = detectModel(model);
    if (!det.available) throw new Error(`${m.name} 不可用（${m.bin} 不在 PATH）`);
  }
  const count = batchSize || book.standards?.batchSize || 3;
  const everyCheck = checkEvery != null ? checkEvery : (cfg?.stateless?.checkEvery ?? 0);

  if (dryRun) {
    const pack = buildBatchPack(book, { count });
    onLog({ level: 'info', msg: '[dry-run] 已组装上下文包，未调用模型、未写文件' });
    return { dryRun: true, pack };
  }

  if (snapshot) { try { const h = gitSnapshot(book.dir, '无状态写作前自动存档'); if (h) onLog({ level: 'info', msg: `已 git 存档：${h}（不满意可回退）` }); } catch {} }

  // 刷新 AGENTS.md/CLAUDE.md/… —— 长驻模式（writer.mjs）写作前一直是这么做的，无状态这条路却漏了，
  // 结果是：引擎升级后改了写作规范，走无状态的书永远拿不到新规范（AGENTS.md 只在建书/改设定时才重写）。
  // 台账快照这次改动尤其吃这一条——规范里那套旧的「台账四层维护 + 3 万字符硬上限」与新结构是冲突的。
  try { refreshContext(book); } catch (e) { onLog({ level: 'warn', msg: '刷新写作规范失败（不阻断）：' + (e.message || e) }); }

  // 老书一次性迁移：把台账的当前态收进顶部快照。在 git 存档之后跑，不满意可整体回退。
  try { await prepareLedger({ book, model, cfg, onLog }); }
  catch (e) { onLog({ level: 'warn', msg: '台账迁移异常（不阻断）：' + (e.message || e) }); }

  const results = [];
  let done = 0, sinceCheck = 0;
  for (let i = 0; ; i++) {
    if (control?.stopped) { onLog({ level: 'act', msg: '收到停止请求 → 已在批间安全停止' }); break; }
    if (!untilTarget && i >= batches) break;

    // 写满目标章数 → 触发到达回调(自动发布)后停止
    const b = getBook(book.slug) || book;
    const target = b.targetChapters || 0;
    if (target > 0 && bookStats(b).chapters >= target) {
      onLog({ level: 'act', msg: `已达目标章数 ${target} → 停止续写` });
      if (onReachedTarget) { try { onReachedTarget(); } catch {} }
      break;
    }

    // 排期够了就别写（每批前都看一次：写完一批、发布一批之后，下一批可能就不需要了）
    if (!ignoreRunway && !dryRun) {
      const minDays = cfg?.writing?.stopWhenRunwayDays ?? 14;
      const g = runwayEnough(b, { minDays, maxChapter: bookStats(b).maxChapter || 0 });
      if (g.enough) { onLog({ level: 'act', msg: `⏹ ${g.text} → 不再续写（要硬写可传 ignoreRunway）` }); break; }
    }

    onLog({ level: 'info', msg: `—— 第 ${i + 1}${untilTarget ? '' : '/' + batches} 批 ——` });
    const r = await writeBatchStateless({ book, model, cfg, count, onLog });
    results.push(r);
    if (r.paused) { onLog({ level: 'act', msg: '⏸ 已在卷口停下等你定大纲——选完会自动接着写' }); break; }
    if (!r.ok && r.wrote <= 0) { onLog({ level: 'warn', msg: '本批无产出，停止（请检查模型/代理/额度）' }); break; }
    done++; sinceCheck++;

    // 批间错峰自检（不在收到停止/已达目标时跑）
    if (everyCheck > 0 && sinceCheck >= everyCheck && !control?.stopped) {
      sinceCheck = 0;
      try { await runCheckStateless({ book, model, cfg, onLog }); } catch (e) { onLog({ level: 'warn', msg: '自检异常（跳过）：' + e.message }); }
    }
  }
  const totalWrote = results.reduce((a, r) => a + (r.wrote || 0), 0);
  onLog({ level: 'act', msg: `无状态写作结束：共 ${results.length} 批、新增 ${totalWrote} 章` });
  return { ok: true, batches: results.length, totalWrote, results };
}

// 仅供测试：自纠进度心跳的几个纯函数。
export { chapterFilesInRange, watchFix, issueBrief, registerIssues, buildRegisterFixInstruction };
