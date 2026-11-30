// 非交互式 CLI 命令
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { loadConfig, updateConfig } from './config.mjs';
import { createBook, listBooksWithStats, getBook } from './books.mjs';
import { detectAll, getModel } from './models.mjs';
import { findUntermExe, findUntermCli, untermVersion, listInstances, readProxyConfig, proxyUrlFrom, resolveProxyNode, sharesGlobalPaneNamespace, versionMismatch } from './unterm.mjs';
import { startWriting } from './writer.mjs';
import { listSessions, sendToBook, streamBook, stopBook, attachAutopilot, sampleTokens } from './attach.mjs';
import { loadUsage, bookUsage, fmtTokens } from './usage.mjs';
import { localHealth, buildModelfile, resolveOllamaBin } from './localai.mjs';
import { c, logLine, hr } from './ui.mjs';
import { updateCadence } from './cadence.mjs';

function parseFlags(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) out[key] = true;
      else { out[key] = next; i++; }
    } else out._.push(a);
  }
  return out;
}

export async function runCli(argv) {
  const [cmd, ...rest] = argv;
  const f = parseFlags(rest);
  const cfg = loadConfig();

  switch (cmd) {
    case 'doctor': return doctor();
    case 'models': return f.list ? listProviderModels(String(f.list)) : models();
    case 'book': return bookCmd(rest, cfg);
    case 'books': return bookList(cfg);
    case 'write': return writeCmd(f, cfg);
    case 'stateless': return statelessCmd(f, cfg);
    case 'ledger': return ledgerCmd(f, cfg);
    case 'gate': return gateCmd(f, cfg);
    case 'sessions': return sessionsCmd(cfg);
    case 'send': return sendCmd(f, cfg);
    case 'watch': return watchCmd(f, cfg);
    case 'autopilot': return autopilotCmd(f, cfg);
    case 'usage': return usageCmd(f, cfg);
    case 'local': return localCmd(f, cfg);
    case 'stop': return stopCmd(f);
    case 'config': return configCmd(f, cfg);
    case 'traffic': return trafficCmd(f, cfg);
    case 'alter': return alterCmd(f, cfg);
    case 'state': return stateCmd(f, cfg);
    case 'payoffs': return payoffsCmd(f, cfg);
    case 'patch': return patchCmd(f, cfg);
    case 'impact': return impactCmd(f, cfg);
    case 'search': return searchCmd(f, cfg);
    case 'health': return healthCmd(f, cfg);
    case 'simulate': return simulateCmd(f, cfg);
    case 'clone': return cloneCmd(f, cfg);
    case 'learn-fanqie': return learnFanqieCmd(f, cfg);
    case 'reference': return reference();
    default:
      console.log('未知命令：' + cmd);
      console.log('可用：doctor | models | local [import] | book new|list | write | stateless | ledger | alter | state | payoffs | patch | health | simulate | clone | learn-fanqie | sessions | send | watch | stop | config | traffic | reference | mcp | tui');
      process.exitCode = 1;
  }
}

async function doctor() {
  console.log(c.bold('\n🩺 环境自检\n') + hr());
  const exe = findUntermExe(), cli = findUntermCli();
  const exeV = exe ? untermVersion(exe) : '';
  line('Unterm GUI', exe ? `${exe}  [${exeV || '?'}]` : '未找到', !!exe);
  line('Unterm CLI', cli || '未找到', !!cli);
  const inst = listInstances();
  line('运行中实例', inst.length ? inst.map(i => `${i.id}(v${i.version})`).join(', ') : '无', true);
  // Unterm ≥0.65：所有窗口共用一个 MCP 端口，pane 编号是全机器的 —— 出问题时这一行最能说明状况
  const shared = sharesGlobalPaneNamespace();
  if (shared !== null) line('pane 命名空间', shared ? '全机器共用（0.65+）：按 shell.cwd 认本书的 pane' : '按窗口独立（旧版）', true);
  // 版本错配：装了多份 Unterm 时，自动找到的可能不是你实际在用的那个
  const mm = versionMismatch();
  if (mm) {
    line('⚠ 版本错配', `将启动 ${mm.binVersion}（${mm.exe}），但运行中的实例是 ${mm.runningVersions.join('/')}`, false);
    console.log(c.gray('   开写作窗口会用上面那个旧二进制。若要改用你实际在跑的那份：'));
    console.log(c.gray('   novel config set --unterm-exe "<新版 unterm.exe 的完整路径>"'));
  }
  const proxy = readProxyConfig();
  // 关着的时候【不要把那行旧地址念出来】——proxy.json 里的 http_proxy 会留着上一个代理，
  // 念出来会让人以为还挂着它（2026-09-28 本机改走 Cisco 之后就是这样）。
  const pxUrl = proxyUrlFrom(proxy);
  const cfgOn = loadConfig().enableProxy;
  line('代理配置', proxy
    ? (pxUrl ? `启用 ${pxUrl} 节点=${proxy.current_node}${cfgOn ? '' : '（但本工具设置里关着，不会注入）'}` : `无代理（unterm 里已关）${cfgOn ? '' : '；本工具设置里也关着'}`)
    : '无', !!proxy);
  console.log(hr());
  for (const m of detectAll()) line('模型 ' + m.name, m.available ? m.path : `不可用（${m.bin} 不在 PATH）`, m.available);
  console.log(hr());
  // 本地模型：可用性不看 PATH、也不看 key，只看那两个本地服务在不在（起没起）。
  try {
    const h = await localHealth(loadConfig());
    line('显卡', h.gpu.ok ? `${h.gpu.name}  ${(h.gpu.totalMb / 1024).toFixed(0)}G 显存（已用 ${(h.gpu.usedMb / 1024).toFixed(1)}G）` : h.gpu.reason, h.gpu.ok);
    line('本地文本服务', h.text.ok
      ? `${h.text.kind === 'ollama' ? 'Ollama' + (h.text.version ? ' v' + h.text.version : '') : 'OpenAI 兼容'} @ ${h.text.baseUrl}｜已装 ${h.text.models.length} 个模型`
      : h.text.error, h.text.ok);
    line('本地出图服务', h.image.ok ? `${h.image.backend === 'a1111' ? 'SD WebUI' : 'ComfyUI'} @ ${h.image.baseUrl}｜${h.image.info}` : h.image.error, h.image.ok);
  } catch (e) { line('本地模型', '体检失败：' + e.message, false); }
  console.log(hr());
  const books = listBooksWithStats();
  line('已登记书目', books.length + ' 本', true);
  console.log('');
}

function localImport(f, cfg) {
  const file = f.file || f._[1];
  if (!file) {
    console.log(c.red('\n用法：') + 'novel local import --file <模型.gguf> [--name qwen3:14b] [--ctx 16384]\n');
    console.log(c.gray('  用途：Ollama 的模型放在 Cloudflare R2，国内常见直连被墙、走代理也持续 EOF，'));
    console.log(c.gray('        `ollama pull` 卡在某个百分比下不完。此时从魔搭下 GGUF 再用这条命令导入。'));
    console.log(c.gray('  魔搭：https://modelscope.cn/models/Qwen/Qwen3-14B-GGUF （选 Q4_K_M）\n'));
    process.exitCode = 1; return;
  }
  if (!fs.existsSync(file)) { console.log(c.red('找不到文件：') + file); process.exitCode = 1; return; }

  const name = f.name || (cfg.api?.local?.model) || 'qwen3:14b';
  const numCtx = Number(f.ctx) || cfg.api?.local?.numCtx || 16384;
  const content = buildModelfile({ ggufPath: path.resolve(file), name, numCtx });
  const mf = path.join(os.tmpdir(), 'novel-Modelfile-' + Date.now());
  fs.writeFileSync(mf, content, 'utf8');

  console.log(c.bold('\n生成的 Modelfile：\n') + hr());
  console.log(c.gray(content) + hr());
  console.log(`导入为 ${c.bold(name)}（要算一遍摘要，约 1–3 分钟）…\n`);

  // 不能只写 'ollama'——Windows 上装完 Ollama，已运行的进程拿不到新 PATH（见 resolveOllamaBin）
  const bin = resolveOllamaBin();
  if (!bin) {
    console.log(c.red('\n找不到 ollama。') + c.gray('先装：winget install Ollama.Ollama；装完若仍报此错，重开一个终端再试。\n'));
    try { fs.unlinkSync(mf); } catch {}
    process.exitCode = 1; return;
  }
  const r = spawnSync(bin, ['create', name, '-f', mf], { encoding: 'utf8', stdio: 'inherit', windowsHide: true });
  try { fs.unlinkSync(mf); } catch {}
  if (r.status !== 0) {
    console.log(c.red('\n导入失败。'));
    console.log(c.gray('  ① 确认 `ollama serve` 已启动（' + bin + '）；'));
    // GGUF 校验失败最常见的原因是【文件下坏了】，而下载工具的断点续传出错时
    // 文件大小往往【分毫不差】——只有逐字节的哈希能发现。所以这里直接给算哈希的命令。
    console.log(c.gray('  ② 若报 GGUF 校验/解析失败，多半是【文件下坏了】。'));
    console.log(c.gray('     ⚠️ 大小对不代表文件对——续传出错时大小常常正好凑对，只有哈希能发现：'));
    console.log('     ' + c.green(`certutil -hashfile "${path.resolve(file)}" SHA256`));
    console.log(c.gray('     跟模型页上的 SHA256 比对，不一致就重新下载。\n'));
    process.exitCode = 1; return;
  }
  console.log(c.green('\n✔ 导入完成。') + c.gray(' 跑 `novel local` 确认，然后在写作台选「本地模型」即可开写。\n'));
}

// novel local —— 本地模型体检 + 按你这块卡的选型建议 + 照着抄的安装命令。
// 存在的意义：本地部署最劝退的不是装，是「装哪个/装多大/为什么这么慢」。这条命令把它一次答完。
async function localCmd(f, cfg) {
  // novel local import --file <x.gguf> [--name qwen3:14b] —— 把手动下来的 GGUF 导进 Ollama。
  // 给「ollama pull 在国内拉不动」这个常见死局用：从魔搭下 GGUF，一条命令导入，效果与 pull 等价。
  if (f._[0] === 'import') return localImport(f, cfg);

  const h = await localHealth(cfg);
  console.log(c.bold('\n🖥️  本地模型体检\n') + hr());

  if (h.gpu.ok) {
    console.log(`${c.green('✔')} 显卡：${c.bold(h.gpu.name)}  ${(h.gpu.totalMb / 1024).toFixed(0)}G 显存（当前空闲 ${(h.gpu.freeMb / 1024).toFixed(1)}G）`);
  } else {
    console.log(`${c.red('✖')} 显卡：${h.gpu.reason}（无独显只能用 CPU 跑，长篇写作会慢到不可用）`);
  }

  const t = h.text;
  if (t.ok) {
    console.log(`${c.green('✔')} 文本服务：${t.kind === 'ollama' ? 'Ollama' + (t.version ? ' v' + t.version : '') : 'OpenAI 兼容服务'} @ ${t.baseUrl}`);
    if (t.models.length) {
      console.log('   已装模型：');
      for (const m of t.models.slice(0, 12)) console.log('     · ' + m.name + (m.sizeText ? c.gray('  ' + m.sizeText) : ''));
    } else console.log(c.gray('   （还没装任何模型）'));
  } else {
    console.log(`${c.red('✖')} 文本服务：${t.error}`);
  }

  const im = h.image;
  console.log(im.ok
    ? `${c.green('✔')} 出图服务：${im.backend === 'a1111' ? 'SD WebUI' : 'ComfyUI'} @ ${im.baseUrl}｜${im.info}`
    : `${c.red('✖')} 出图服务：${im.error}`);

  // —— 选型建议 ——
  console.log(hr());
  const rt = h.recommend.text, ri = h.recommend.image;
  console.log(c.bold('📝 写中文网文该用哪个模型'));
  console.log('   ' + c.gray('结论：选 Qwen 系，不要 Gemma。Gemma 中文有明显翻译腔（正是本项目 deslop 闸在治的东西），'));
  console.log('   ' + c.gray('且 Gemma 只能看图不能出图，出图那半边它根本接不上。'));
  console.log(`   ${c.bold('推荐')}：${c.green(rt.pick.model)}（${rt.pick.q}，${rt.pick.size}）`);
  console.log('   ' + c.gray(rt.pick.note));
  console.log('   ' + c.gray('装：') + `ollama pull ${rt.pick.model}`);
  console.log('');
  console.log(c.bold('🎨 出封面底图该用哪个模型'));
  console.log(`   ${c.bold('推荐')}：${c.green(ri.pick)}`);
  console.log('   ' + c.gray(ri.note));
  if (ri.alt) console.log('   ' + c.gray('备选：' + ri.alt));
  // —— 显存实测优先于估算 ——
  const ld = h.loaded;
  if (ld) {
    const tag = ld.verdict === 'full-gpu' ? c.green('全部在显存 ✔')
      : ld.verdict === 'mostly-gpu' ? c.yellow('大部分在显存')
      : c.red('已溢出到内存，会明显变慢');
    console.log(c.bold('⚡ 显存实测') + `（${ld.name} 已加载）`);
    console.log(`   ${ld.vramGb}G 在显存 / ${ld.cpuGb}G 在内存 = ${ld.gpuPct}% 上卡 —— ${tag}`);
    if (ld.verdict === 'spilled') {
      console.log('   ' + c.gray('处理：① setx OLLAMA_FLASH_ATTENTION 1 且 setx OLLAMA_KV_CACHE_TYPE q8_0；'));
      console.log('   ' + c.gray('      ② 或把「本地上下文长度」从 16384 降到 12288；③ 或换小一档模型'));
    }
    console.log('');
  }
  // —— 显存预算：本地写作最容易吃暗亏的地方（模型没加载时只能估算）——
  const tu = ld ? null : h.tuning;
  if (tu && tu.need) {
    console.log(c.bold('⚡ 显存调优（重要）'));
    console.log('   ' + c.red('⚠ ') + tu.why);
    console.log('   ' + c.gray('设这两个环境变量后重启 ollama serve：'));
    for (const [k, v] of tu.env) console.log('     ' + c.green(`setx ${k} ${v}`));
    if (tu.suggestCtx) {
      console.log('   ' + c.gray('开完 KV 量化后，能全量入显存的最大上下文长度：')
        + c.green(String(tu.suggestCtx)) + c.gray('（设置页「本地上下文长度」填这个）'));
    }
    console.log('');
  } else if (tu) {
    console.log(c.bold('⚡ 显存预算') + c.gray(`：权重+KV ≈ ${tu.f16.totalGb}G / 可用 ${tu.f16.usableGb}G —— 放得下，无需调优`));
    console.log('');
  }
  console.log(c.gray('详细部署步骤见 docs/本地模型.md；配好后在写作台选「本地模型（Ollama·免费·离线）」即可开写。'));
  console.log('');
}

// novel models --list <provider>：向该家的 /models 端点问一句"你有哪些模型"。
// 订阅制平台的模型名跟按量付费那套完全不同（qwen-plus vs qwen3.8-max），
// 没有这条命令，用户只能对着 404 Model not exist 猜。
async function listProviderModels(provider) {
  const { API_PROVIDERS, resolveProviderCfg } = await import('./apichat.mjs');
  if (!API_PROVIDERS[provider]) {
    console.log(c.red('未知提供方：') + provider);
    console.log(c.gray('可选：' + Object.keys(API_PROVIDERS).join(' / ')));
    process.exitCode = 1; return;
  }
  const pc = resolveProviderCfg(provider, loadConfig());
  if (!pc.keyless && !pc.apiKey) { console.log(c.red('还没配 ' + pc.name + ' 的 API Key')); process.exitCode = 1; return; }
  console.log(c.gray('  ' + pc.baseUrl + '/models'));
  try {
    const r = await fetch(pc.baseUrl + '/models', {
      headers: { Authorization: 'Bearer ' + (pc.apiKey || 'local') },
      signal: AbortSignal.timeout(20000),
    });
    const j = await r.json().catch(() => null);
    if (!r.ok) { console.log(c.red('  HTTP ' + r.status + '：') + JSON.stringify(j?.error || j).slice(0, 200)); process.exitCode = 1; return; }
    const ids = (j?.data || j?.models || []).map(x => x.id || x.name).filter(Boolean);
    if (!ids.length) { console.log(c.gray('  （该端点没返回模型列表）')); return; }
    console.log(c.bold(`\n  ${pc.name} 可用模型 ${ids.length} 个：`));
    for (const id of ids) console.log('    ' + (id === pc.model ? c.green(id + '  ← 当前') : id));
    console.log(c.gray('\n  改用哪个：novel config set 里改 api.' + provider + '.model，或在设置页填\n'));
  } catch (e) { console.log(c.red('  请求失败：') + (e.message || e)); process.exitCode = 1; }
}

function models() {
  console.log(c.bold('\n模型 CLI 可用性\n') + hr());
  for (const m of detectAll()) {
    console.log(`${m.available ? c.green('✔') : c.red('✖')} ${c.bold(m.name)}  (${m.bin})`);
    console.log('   ' + c.gray(m.available ? m.path : '不可用：unterm-cli agent install ' + m.untermAgentId));
    console.log('   ' + c.gray(m.note));
  }
  console.log('');
}

function bookCmd(rest, cfg) {
  const [sub, ...r] = rest;
  const f = parseFlags(r);
  if (sub === 'new') {
    const book = createBook({
      title: f.title || f._[0],
      genre: f.genre, model: f.model,
      totalWords: f.words, volumes: f.volumes, chaptersPerVolume: f.cpv,
      batchSize: f.batch ? Number(f.batch) : undefined,
    }, cfg);
    console.log(c.green('\n✔ 已创建《' + book.title + '》'));
    console.log('   目录：' + book.dir);
    console.log('   profile：' + book.profile);
    console.log('   默认模型：' + book.model);
    console.log(c.gray('   已生成 novel_bible.md / chapter_index.md / outlines / AGENTS.md / CLAUDE.md / GEMINI.md\n'));
    return;
  }
  if (sub === 'list' || !sub) return bookList(cfg);
  console.log('book 子命令：new | list');
}

function bookList(cfg) {
  const books = listBooksWithStats();
  console.log(c.bold('\n📚 书架') + c.gray(`  (书库：${cfg.workspace})\n`) + hr());
  if (!books.length) { console.log(c.gray('  还没有书。用 `novel book new --title "书名"` 新建。\n')); return; }
  for (const b of books) {
    console.log(`${c.cyan('《' + b.title + '》')}  ${c.gray(b.genre || '')}`);
    console.log(`   ${c.gray('profile=' + b.profile + '  模型=' + b.model + '  章节=' + b.stats.chapters + '  ' + b.stats.kb + 'KB  tokens≈' + fmtTokens(bookUsage(b.slug)))}`);
    // 断更状态放在书架上，是因为它必须【不用找就能看见】：圣女 167 万字在读 1，
    // 就是没人盯着"上次更新是哪天"。详见 src/cadence.mjs。
    const cd = updateCadence(b, { maxChapter: b.stats.maxChapter });
    if (cd.level !== 'none' && cd.level !== 'done') {
      const paint = { dead: c.red, danger: c.red, warn: c.yellow, thin: c.yellow, ok: c.gray }[cd.level] || c.gray;
      const mark = { dead: '🛑', danger: '⚠️', warn: '⚠️', thin: '📉', ok: '　' }[cd.level] || '　';
      console.log(`   ${mark} ${paint(cd.text)}`);
    }
    console.log(`   ${c.gray(b.dir)}`);
  }
  console.log('');
}

async function writeCmd(f, cfg) {
  const id = f.book || f._[0];
  if (!id) { console.log('用法：novel write --book "书名" --model codex --task "续写5章并自检"'); process.exitCode = 1; return; }
  const book = getBook(id);
  if (!book) { console.log(c.red('找不到书：' + id)); process.exitCode = 1; return; }
  const model = f.model || book.model || cfg.defaultModel;
  // --until N：本轮写到第 N 章就停（不改书的 targetChapters）。光在 --task 里写「只写一章」没用，
  // 那只是给模型的 prompt，autopilot 照样会在它空闲时发「继续」。
  const untilChapter = Math.max(0, parseInt(f.until || '0', 10) || 0);
  const instruction = f.task || f.instruction ||
    `请阅读本项目的 AGENTS.md/CLAUDE.md 写作规范与 novel_bible.md，然后续写下一批 ${book.standards?.batchSize || 5} 章并在结束后自检。`;

  if (f.dry) {
    const { writeLaunchScript } = await import('./writer.mjs');
    const p = writeLaunchScript(book, model, instruction, cfg);
    console.log(c.yellow('\n[dry-run] 已生成 launch.ps1，但不启动窗口：') + '\n' + p);
    const { winShell } = await import('./unterm.mjs');
    console.log(c.gray('\n将会执行：') + `\n  unterm.exe --profile ${book.profile} start --always-new-process --cwd "${book.dir}" -e ${winShell()} -NoExit -File "${p}"`);
    console.log(c.gray('  模型：') + getModel(model).name + c.gray('  指令：') + instruction + '\n');
    return;
  }

  console.log(c.bold(`\n✍️  开始写作《${book.title}》  模型=${getModel(model).name}`));
  console.log(c.gray('   指令：' + instruction));
  // 把本轮停止点打出来：没有这一行，作者不知道这一轮会写到哪。
  // 【任务 prompt 里写「只写一章」是拦不住 autopilot 的】——那是给模型的话，
  // autopilot 只看 untilChapter / targetChapters / 续写次数上限这三个数。
  console.log(c.gray(untilChapter
    ? `   本轮停止点：写到第 ${untilChapter} 章即停`
    : `   本轮停止点：未设 —— 会一直续写到书的目标章数或第 ${cfg.autopilot?.maxAutoContinue || 40} 次续写为止（--until N 可限定）`));
  console.log(hr());
  const onLog = (e) => console.log('  ' + logLine(e));
  try {
    const sess = await startWriting({ book, model, instruction, cfg, onLog, untilChapter });
    console.log(hr());
    console.log(c.green(`✔ 已在新窗口启动，autopilot ${cfg.autopilot.enabled ? '运行中' : '已关闭'}。实例=${sess.instance.id} pane=${sess.paneId}`));
    console.log(c.gray('  在弹出的 Unterm 窗口里实时观看写作；Ctrl+C 退出本监控（窗口继续运行）。\n'));
    // 保持进程存活以维持 autopilot
    if (cfg.autopilot.enabled) {
      process.stdin.resume();
      await new Promise(() => {});
    }
  } catch (e) {
    console.log(c.red('✖ ' + e.message));
    process.exitCode = 1;
  }
}

// 无状态分章写作：每批全新无头进程 + 精准重喂上下文包（省 token、防漂移）。
// 用法：novel stateless --book 书名 [--model codex] [--n 批数] [--batch 每批章数] [--dry]
// novel ledger [--book 书名] [--migrate] [--model codex]
// 台账当前态快照的体检 / 迁移。没有快照结构的书，写作时每批只喂得进台账的一小截（且是最早那截），
// 这个命令让这件事看得见、也能当场补上，而不是只能等下一次写作时顺带跑。
// 章节审校闸：把【人眼才看得出的毛病】捞出来（套话/禁用词/钩子没接/普法旁白/别名冲突）。
// 用法：novel gate --book 书名 [--vol 卷01] [--fix-hint]
// 每本书的禁用词与别名对放在书目录下 gate.json；没有这个文件也能跑，只是少了那两道闸。
// 为什么要有它：2026-09-20 写岳飞新书前六章，字数/段落/对话/省略号全绿、抽样也好看，
// 逐行通读却查出三轮七类问题（详见 src/chapgate.mjs 顶部）。指标量形式，这道闸量逻辑。
async function gateCmd(f, cfg) {
  const { gateChapter, checkAliases, namesFromLedger, loadVolumeChapters } = await import('./chapgate.mjs');
  const fs = await import('node:fs');
  const path = await import('node:path');
  const id = f.book || f._[0];
  const book = id ? getBook(id) : null;
  if (!book) { console.log(c.red(id ? '找不到书：' + id : '用法：novel gate --book "书名" [--vol 卷01]')); process.exitCode = 1; return; }

  // novel gate --book X --probe-oral ：拿这本书自己的正文探底，导一张专属口语表写进 gate.json。
  // 为什么要有它：一张豫北表量遍所有书是错的——三国书 113 章全判书面腔、修仙书 499 章 100% 不达标，
  // 数值没错，结论没法用。手工一本配一张表又不可持续，所以让书自己说它是什么腔。
  if (f['probe-oral'] || f.probeOral) return probeOralCmd(book, f);

  // novel gate --book X --fix-style [--from N --to M] ：指纹判出哪几章漂了，就让模型改回来，
  // 改完【再量一遍】，不达标重来，到上限停住交给人。这是整套闸的闭环那一步。
  if (f['fix-style'] || f.fixStyle) {
    const { fixStyleRange } = await import('./stylefix.mjs');
    const r = await fixStyleRange(book, {
      from: parseInt(f.from || '1', 10) || 1,
      to: parseInt(f.to || '0', 10) || 0,
      cfg, model: f.model || null,
      maxRounds: parseInt(f.rounds || '2', 10) || 2,
      dryRun: !!f.dry,
      onLog: (e) => console.log((e.level === 'warn' ? c.yellow('  ! ') : e.level === 'act' ? c.cyan('  > ') : '  ') + e.msg),
    });
    if (!r.ok) { console.log(c.red('  ' + r.reason)); process.exitCode = 1; return; }
    console.log(hr());
    console.log(`  已回正 ${r.done.length}/${r.total} 章` + (r.failed.length ? c.yellow(`，仍未达标 ${r.failed.length} 章：第 ${r.failed.map(x => x.num).join('、')} 章`) : ''));
    if (r.failed.length) console.log(c.gray('  这几章要人看一眼——模型改了两轮还压不下来，多半是剧情本身就要那个腔调，或者范本不对味。'));
    return;
  }

  // novel gate --book X --probe-style ：拿这本书已写的章导出【文风指纹】+ 自动挑范本。
  // 指纹负责判（偏离本书自身分布就报），范本负责示范（写作时固定喂给模型）。
  // 缺了范本这一半，模型只会在数值上兜圈子——光说"别那样写"，不给"这样写"。
  if (f['probe-style'] || f.probeStyle) {
    const { probeStyle } = await import('./stylefp.mjs');
    const upto = parseInt(f.upto || '0', 10) || 0;
    const r = probeStyle(book.dir, { n: parseInt(f.n || '3', 10) || 3, upto });
    if (!r.ok) { console.log(c.red('  ' + r.reason)); process.exitCode = 1; return; }
    console.log(c.bold(`
📐 文风指纹 ·《${book.title}》`) + c.gray(`  （量了 ${r.fingerprint.chapters} 章${upto ? '，只到第 ' + upto + ' 章' : ''}）
`) + hr());
    const L = { bangPerK: '感叹号/千字', similePerK: '如…般比喻/千字', cheerPerK: '旁白喝彩/千字', avgLen: '均句长', avgPara: '字/段', shortRatio: '短句占比' };
    for (const [k, a] of Object.entries(r.fingerprint.axes)) {
      const lim = a.max !== undefined ? `上限 ${a.max}` : `下限 ${a.min}`;
      console.log(`  ${(L[k] || k).padEnd(16)} 中位 ${String(a.p50).padStart(6)}   ${lim}`);
    }
    console.log(hr());
    console.log('  范本已挂：' + r.picks.map(p => p.name).join('、'));
    console.log(c.gray('  存放于 ' + r.refDir + '（写作时会喂给模型；你也可以自己往里放认可的文字）'));
    console.log(c.gray('  判据存进 gate.json 的 styleFingerprint —— 节奏闸照它判「是不是换了个人写」'));
    return;
  }

  const readSafe = (p) => { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } };
  const conf = (() => { try { return JSON.parse(readSafe(path.join(book.dir, 'gate.json')) || '{}'); } catch { return {}; } })();
  const banned = conf.banned || [];
  const aliases = conf.aliases || [];
  const names = [...new Set([...(conf.names || []), ...namesFromLedger(readSafe(path.join(book.dir, 'continuity_ledger.md')))])];

  let vols = f.vol ? [String(f.vol)] : [];
  if (!vols.length) {
    try { vols = fs.readdirSync(path.join(book.dir, 'chapters'), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort(); } catch {}
  }

  console.log(c.bold(`\n🚦 章节审校闸 · 《${book.title}》\n`) + hr());
  const { ORAL_MARKER_SETS, DEFAULT_ORAL_SET } = await import('./chapgate.mjs');
  const oralName = conf.oralMarkers?.length ? '自带表' : (conf.oralSet || DEFAULT_ORAL_SET);
  console.log(c.gray(`  专名表 ${names.length} 个（台账 + gate.json）｜禁用词 ${banned.length} 条｜别名对 ${aliases.length} 组｜口语表「${oralName}」`));
  if (!conf.oralSet && !conf.oralMarkers?.length) {
    console.log(c.gray(`        口语表默认是北方官话（豫北）。背景不对的书要在 gate.json 里换：${Object.keys(ORAL_MARKER_SETS).map(k => `"oralSet":"${k}"`).join(' / ')}`));
  } else if (ORAL_MARKER_SETS[conf.oralSet] && !ORAL_MARKER_SETS[conf.oralSet].calibrated) {
    console.log(c.yellow(`        ⚠ 「${conf.oralSet}」表的阈值【未经朱雀标定】，是暂定值——口语那一项只当相对指标看，别拿它下死结论`));
  } else if (conf.oralMarkers?.length) {
    const th = conf.oralThresholds || {};
    console.log(c.gray(`        自带表 ${conf.oralMarkers.length} 个词，阈值 ${th.minPerK ?? '(默认)'}/千字、单词上限 ${th.maxShare != null ? Math.round(th.maxShare * 100) + '%' : '(默认)'}（探底导出，未经朱雀标定）`));
    if (th.整书提醒) console.log(c.yellow('        ' + th.整书提醒));
  }
  console.log('');

  let bad = 0, total = 0, noted = 0;
  const allTexts = [];
  for (const vol of vols) {
    const chs = loadVolumeChapters(book.dir, vol);
    if (!chs.length) continue;
    for (let i = 0; i < chs.length; i++) {
      const cur = chs[i];
      allTexts.push(cur.text);
      total++;
      const r = gateChapter({
        text: cur.text, prevText: i ? chs[i - 1].text : '',
        history: chs.slice(0, Math.max(0, i - 1)).map(x => x.text).join('\n'),   // 此前各章：用来认出常驻角色
        names, banned,
        slopOff: { ignoreKinds: conf.slopOff?.kinds || [], ignoreWords: conf.slopOff?.words || [] },
        expoOff: !!conf.expoOff, hookOff: !!conf.hookOff, stereoOff: !!conf.stereoOff, rhythmOff: !!conf.rhythmOff,
        // 口语表按书的背景走：三国书拿豫北表量，113 章会全判"书面腔"，数值没错但结论没法用
        oralSet: conf.oralSet, oralMarkers: conf.oralMarkers,
        // 探底导出的阈值（novel gate --probe-oral 写进 gate.json 的）也要生效，
        // 否则自带表配着豫北的 20/千字 用，等于没换
        minPerK: conf.oralThresholds?.minPerK, hardFloor: conf.oralThresholds?.hardFloor, maxShare: conf.oralThresholds?.maxShare,
      });
      if (r.ok) {
        // 单处套话只作提示，不算事故——要卡的是密度不是总数（见 chapgate.scanSlop 顶部）
        if (r.notes.length && !f.quiet) {
          console.log(`  ${c.cyan('✔')} ${cur.file}  ${c.gray('· ' + r.notes.join('；'))}`);
          for (const h of r.slop.hits) console.log(`      ${c.gray(`提示 第${h.line}行「${h.word}」(${h.kind})`)}`);
          noted++;
        } else console.log(`  ${c.cyan('✔')} ${cur.file}`);
        continue;
      }
      bad++;
      console.log(`  ${c.red('✘')} ${c.bold(cur.file)}  ${c.red(r.problems.join('；'))}`);
      for (const h of r.banned.hits) console.log(`      ${c.red('禁用词')} 第${h.line}行「${h.word}」${h.why ? c.gray('—— ' + h.why) : ''}`);
      for (const h of r.slop.hits) console.log(`      ${c.gray('套话')} 第${h.line}行「${h.word}」(${h.kind})`);
      for (const n of r.hook.dropped) console.log(`      ${c.red('钩子断')} 上一章结尾抛出「${n}」，这一章整章没出现`);
      for (const h of r.exposition.hits) console.log(`      ${c.gray('普法旁白')} 第${h.line}行：${h.text}…`);
      for (const p of (r.stereo?.problems || [])) console.log(`      ${c.red('句式扎堆')} ${p}`);
      for (const p of (r.rhythm?.problems || [])) console.log(`      ${c.red('节奏规整')} ${p}`);
    }
  }

  if (aliases.length) {
    const al = checkAliases(allTexts, aliases);
    if (!al.ok) {
      bad += al.conflicts.length;
      console.log('\n  ' + c.red('别名冲突（同一个人/同一个数被写成两种）'));
      for (const x of al.conflicts) console.log(`      「${x.a}」出现在第 ${x.aAt.join('、')} 章，「${x.b}」出现在第 ${x.bAt.join('、')} 章 ${x.why ? c.gray('—— ' + x.why) : ''}`);
    }
  }

  console.log('\n' + hr());
  console.log(bad ? c.red(`  ${total} 章里 ${bad} 章要改`) : c.cyan(`  ${total} 章全部通过`) + (noted ? c.gray(`（另有 ${noted} 章各有一处套话，只作提示——要卡的是密度不是总数）`) : ''));
  if (!banned.length && !aliases.length) {
    console.log(c.gray(`  提示：在 ${path.join(book.dir, 'gate.json')} 里配 banned / aliases，能多两道最便宜的闸`));
    console.log(c.gray('        {"banned":[{"word":"赵四","why":"死者是周德昌"}],"aliases":[["王荣","张保","同一个里正"]]}'));
  }
  console.log('');
  process.exitCode = bad ? 1 : 0;
}

async function ledgerCmd(f, cfg) {
  const { inspect: inspectLedger, needsSeed } = await import('./ledgersnap.mjs');
  const { bookStats } = await import('./books.mjs');
  const id = f.book || f._[0];

  const rows = id ? [getBook(id)].filter(Boolean) : listBooksWithStats(cfg).map(b => getBook(b.slug) || b);
  if (!rows.length) { console.log(c.red(id ? '找不到书：' + id : '还没有书')); process.exitCode = 1; return; }

  console.log(c.bold('\n📌 台账当前态快照体检\n') + hr());
  for (const b of rows) {
    const ins = inspectLedger(b.dir);
    const st = bookStats(b);
    if (!ins.exists) { console.log(`  ${c.gray('—')} ${b.title}：无台账文件`); continue; }
    const need = needsSeed(b.dir, st.maxChapter || 0);
    const tag = !need.need ? c.cyan('快照正常') : c.red('要补快照');
    console.log(`  ${tag}  ${c.bold(b.title)}  ${c.gray(`（已写 ${st.chapters || 0} 章）`)}`);
    console.log(`         台账 ${(ins.bytes / 1024).toFixed(0)}KB / ${ins.chars.toLocaleString()} 字符`);
    if (!ins.structured) {
      // 台账小到能整份喂进去时，"只喂得进 X%"没有意义——缺的只是结构本身
      console.log(c.red('         ⚠️ 没有快照结构' +
        (ins.fedRatio < 1 ? `，写作时只喂得进 ${(ins.fedRatio * 100).toFixed(1)}%，且是最早写的那一截` : '（台账还小，目前能整份喂入，但迟早会超）')));
    } else if (need.need) {
      // 「有结构但空」——模型照着提示词自己建了半个结构却没填，这比没结构更隐蔽也更糟
      console.log(c.red(`         ⚠️ 快照结构在、内容是空的（${ins.snapshotChars} 字符 / 实质 ${ins.substance} 字` +
        `${ins.progress < 0 ? '、无进度锚点' : ''}）——每批喂进去的等于一张空表`));
    } else {
      const behind = (st.maxChapter || 0) - ins.progress;
      console.log(`         快照 ${ins.snapshotChars} 字符、实质 ${ins.substance} 字、进度第 ${ins.progress} 章` +
        (behind > 0 ? c.red(`（落后实际 ${behind} 章，写后闸会在下批写完时补上）`) : c.gray('（已跟上）')));
    }
  }
  console.log(hr());

  if (!f.migrate) {
    console.log(c.gray('  补快照：novel ledger --book <书名> --migrate [--model codex]'));
    console.log(c.gray('  （下一次无状态写作也会自动补，这里只是让你能主动跑）\n'));
    return;
  }

  const targets = rows.filter(b => needsSeed(b.dir, bookStats(b).maxChapter || 0).need);
  if (!targets.length) { console.log(c.cyan('  所有目标书都已有快照结构，无需迁移\n')); return; }

  const { prepareLedger } = await import('./statelessWriter.mjs');
  for (const b of targets) {
    const model = f.model || b.model || cfg.defaultModel;
    console.log(c.bold(`\n▶ ${b.title}`) + c.gray(`（${model}）`));
    const r = await prepareLedger({ book: b, model, cfg, onLog: (e) => logLine(e) });
    console.log(r.ok ? c.cyan('  ✅ 快照已建立') : c.red('  ❌ 未建立（台账已还原原文，写作不受影响）'));
  }
  console.log('');
}

async function statelessCmd(f, cfg) {
  const id = f.book || f._[0];
  if (!id) { console.log('用法：novel stateless --book 书名 [--model codex] [--n 1] [--batch 3] [--dry]'); process.exitCode = 1; return; }
  const book = getBook(id);
  if (!book) { console.log(c.red('找不到书：' + id)); process.exitCode = 1; return; }
  const model = f.model || book.model || cfg.defaultModel;
  const batches = Math.max(1, parseInt(f.n, 10) || 1);
  const batchSize = f.batch ? Math.max(1, parseInt(f.batch, 10)) : (book.standards?.batchSize || 3);
  const { runStateless, writeBatchStateless } = await import('./statelessWriter.mjs');

  if (f.dry) {
    const pack = await writeBatchStateless({ book, model, cfg, count: batchSize, dryRun: true });
    const s = pack.sizes, mt = pack.meta;
    console.log(c.bold(`\n🧪 [dry-run] 《${book.title}》无状态上下文包（不调模型、不写文件）\n`) + hr());
    console.log(`  续写区间：第 ${c.cyan(String(mt.nextNum).padStart(3, '0'))}–${c.cyan(String(mt.lastNum).padStart(3, '0'))} 章（共 ${mt.count} 章，当前卷${mt.volNum}，已写 ${mt.totalChapters} 章）`);
    console.log(hr());
    console.log('  上下文包各部分体积（字符数）：');
    console.log(`    设定圣经摘录   ${String(s.bible).padStart(6)}`);
    console.log(`    本卷分章大纲   ${String(s.outline).padStart(6)}`);
    console.log(`    主线伏笔表     ${String(s.foreshadow).padStart(6)}`);
    console.log(`    连贯性台账     ${String(s.ledger).padStart(6)}` +
      (s.ledgerStale ? c.red('  ⚠️ 本书无当前态快照，这里只是台账尾部一截（novel ledger --migrate 可补）') : ''));
    console.log(`    上一章结尾     ${String(s.lastTail).padStart(6)}`);
    console.log(`    近期章名表     ${String(s.names).padStart(6)}`);
    console.log(`    最近自检未决   ${String(s.review).padStart(6)}`);
    console.log(hr());
    console.log(`  ${c.bold('整包合计')}：${c.cyan(s.promptChars.toLocaleString())} 字符 ≈ ${c.cyan(s.estTokens.toLocaleString())} tokens ${c.gray('（每批固定，不随已写章数增长）')}`);
    console.log(c.gray('\n  ── 完整 prompt 预览（前 1600 字）──'));
    console.log(pack.prompt.slice(0, 1600) + c.gray('\n  …（略）\n'));
    return;
  }

  console.log(c.bold(`\n✍️  无状态写作《${book.title}》  模型=${getModel(model).name}  ${batches} 批 × ${batchSize} 章`));
  console.log(c.gray('  每批全新进程，写完即弃会话；上下文由精准上下文包重喂。\n') + hr());
  try {
    const r = await runStateless({ book, model, cfg, batches, batchSize, onLog: (e) => console.log('  ' + logLine(e)) });
    console.log(hr());
    console.log(c.green(`✔ 完成：${r.batches} 批，新增 ${r.totalWrote} 章。`) + c.gray('  用 `novel usage --book ' + id + '` 看 token。\n'));
  } catch (e) { console.log(c.red('✖ ' + e.message)); process.exitCode = 1; }
}

async function sessionsCmd(cfg) {
  const ss = listSessions();
  console.log(c.bold('\n🟢 运行中的写作会话\n') + hr());
  if (!ss.length) { console.log(c.gray('  无。用 `novel write --book 书名` 启动。\n')); return; }
  for (const s of ss) {
    const tk = await sampleTokens(s.slug, cfg).catch(() => null);  // 实时采样当前 token
    const tkStr = tk ? '  tokens(本会话)≈' + fmtTokens(tk) : '';
    console.log(`${c.cyan('《' + s.title + '》')}  ${c.gray('模型=' + s.model + ' · 实例=' + s.instanceId + ' · pane=' + s.pane + ' · pid=' + s.pid + tkStr)}`);
    console.log(c.gray('   起于 ' + s.startedAt + '  累计 tokens≈' + fmtTokens(bookUsage(s.slug))));
  }
  console.log(c.gray('\n  穿插指令: novel send --book 书名 --task "..."   实时镜像: novel watch --book 书名\n'));
}

function usageCmd(f, cfg) {
  const u = loadUsage();
  const id = f.book || f._[0];
  console.log(c.bold('\n📊 Token 用量统计') + c.gray('  (来源：各 agent TUI 的累计 token；约数)\n') + hr());
  const slugs = id ? [resolveSlug(id)] : Object.keys(u.books);
  if (!slugs.length) { console.log(c.gray('  暂无用量记录。开始写作后自动统计。\n')); return; }
  let grand = 0;
  for (const slug of slugs) {
    const b = u.books[slug];
    if (!b) { console.log(c.gray('  ' + slug + '：无记录')); continue; }
    grand += b.total;
    const book = listBooksWithStats().find(x => x.slug === slug);
    console.log(`${c.cyan('《' + (book?.title || slug) + '》')}  ${c.bold(fmtTokens(b.total))} tokens  ${c.gray('(' + b.total.toLocaleString() + ')')}`);
    const sk = Object.keys(b.sessions || {});
    console.log(c.gray('   写作会话数 ' + sk.length + ' · 最近更新 ' + (b.updatedAt || '-')));
  }
  if (slugs.length > 1) console.log(hr() + '\n' + c.bold('合计：') + c.cyan(fmtTokens(grand)) + c.gray(' tokens (' + grand.toLocaleString() + ')'));
  console.log('');
}

async function sendCmd(f, cfg) {
  const id = f.book || f._[0];
  const text = f.task || f.instruction || f._.slice(1).join(' ');
  if (!id || !text) { console.log('用法：novel send --book 书名 --task "穿插的指令"'); process.exitCode = 1; return; }
  const slug = resolveSlug(id);
  try {
    const r = await sendToBook(slug, text, cfg);
    console.log(c.green(`✔ 已穿插指令到《${id}》(实例 ${r.instance}, pane ${r.pane})`));
    console.log(c.gray('  内容：' + text));
  } catch (e) { console.log(c.red('✖ ' + e.message)); process.exitCode = 1; }
}

async function watchCmd(f, cfg) {
  const id = f.book || f._[0];
  if (!id) { console.log('用法：novel watch --book 书名   (Ctrl+C 退出)'); process.exitCode = 1; return; }
  const slug = resolveSlug(id);
  console.log(c.gray(`镜像《${id}》的窗口实时内容（Ctrl+C 退出）…`));
  let handle;
  try {
    handle = await streamBook(slug, cfg, (txt) => {
      process.stdout.write('\x1b[2J\x1b[H');  // 清屏到左上
      console.log(c.cyan(`── 《${id}》实时镜像 ` + new Date().toLocaleTimeString() + ' ──'));
      console.log(txt);
    }, { intervalMs: 1000 });
  } catch (e) { console.log(c.red('✖ ' + e.message)); process.exitCode = 1; return; }
  process.on('SIGINT', () => { handle.stop(); console.log(c.gray('\n已停止镜像。')); process.exit(0); });
  await new Promise(() => {});  // 保持运行直到 Ctrl+C
}

async function autopilotCmd(f, cfg) {
  const id = f.book || f._[0];
  if (!id) { console.log('用法：novel autopilot --book 书名   (给已运行的会话挂上自动监控，Ctrl+C 退出)'); process.exitCode = 1; return; }
  const slug = resolveSlug(id);
  console.log(c.gray(`给《${id}》挂上 autopilot 自动监控应答（Ctrl+C 退出）…`));
  try {
    const h = await attachAutopilot(slug, cfg, (e) => console.log('  ' + logLine(e)));
    process.on('SIGINT', () => { h.stop(); console.log(c.gray('\n已分离 autopilot。')); process.exit(0); });
    await new Promise(() => {});
  } catch (e) { console.log(c.red('✖ ' + e.message)); process.exitCode = 1; }
}

function stopCmd(f) {
  const id = f.book || f._[0];
  if (!id) { console.log('用法：novel stop --book 书名'); process.exitCode = 1; return; }
  const r = stopBook(resolveSlug(id));
  if (r.ok) console.log(c.green(`✔ 已停止《${id}》并关闭其 Unterm 窗口 (pid ${r.killed})`));
  else console.log(c.yellow('未找到运行中会话：' + id));
}

function resolveSlug(id) {
  const b = getBook(id);
  if (b) return b.slug;
  // 可能直接给的就是 slug
  return id;
}

function configCmd(f, cfg) {
  if (f._[0] === 'set' || f.set) {
    const patch = {};
    if (f.workspace) patch.workspace = path.resolve(f.workspace);
    if (f.model) patch.defaultModel = f.model;
    if (f.proxy === 'off') patch.enableProxy = false;
    if (f.proxy && f.proxy !== 'off') { patch.enableProxy = true; patch.proxyNode = f.proxy; }
    if (f.autopilot === 'off') patch.autopilot = { enabled: false };
    if (f.autopilot === 'on') patch.autopilot = { enabled: true };
    // 手动指定 Unterm 二进制（机器上装了多份时用）。传 'auto' 清空、回到自动查找。
    for (const [flag, key] of [['unterm-exe', 'untermExe'], ['unterm-cli', 'untermCli']]) {
      const v = f[flag];
      if (!v || v === true) continue;
      if (v === 'auto') { patch[key] = ''; continue; }
      const abs = path.resolve(String(v));
      if (!fs.existsSync(abs)) { console.log(c.red('找不到文件：') + abs); process.exitCode = 1; return; }
      patch[key] = abs;
    }
    const out = updateConfig(patch);
    console.log(c.green('✔ 已更新配置'));
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  console.log(c.bold('\n当前配置\n') + hr());
  console.log(JSON.stringify(cfg, null, 2) + '\n');
  console.log(c.gray('修改：novel config set --workspace D:\\path --model codex --proxy auto --autopilot on'));
}

function reference() {
  const cli = findUntermCli();
  if (!cli) { console.log(c.red('unterm-cli 未找到')); return; }
  const r = spawnSync(cli, ['reference'], { encoding: 'utf8', stdio: 'inherit' });
  if (r.status !== 0) console.log(c.gray('（reference 需连接到 0.22+ 实例；可改用 doctor 查看本机状态）'));
}

function line(label, val, ok) {
  const mark = ok ? c.green('✔') : c.red('✖');
  console.log(`${mark} ${c.bold(label.padEnd(14))} ${c.gray(val)}`);
}


// 探底并导出这本书专属的口语表。--dry 只看不写。
async function probeOralCmd(book, f) {
  const { probeBook, deriveOralTable, writeGateOral } = await import('./oralprobe.mjs');
  console.log(c.bold(`
🔍 口语表探底 · 《${book.title}》
`) + hr());
  const probe = probeBook(book.dir);
  if (!probe.ok) { console.log(c.red('  ' + probe.reason)); process.exitCode = 1; return; }
  console.log(c.gray(`  探底：${probe.chapters} 章 / ${probe.han} 汉字`));
  const fam = Object.entries(probe.byFamily).sort((a, b) => b[1] - a[1]);
  console.log(c.gray('  语体画像：') + fam.map(([k, v]) => `${k} ${v}`).join('　'));
  console.log('');

  if (probe.建议用预设) {
    console.log('  ' + c.yellow('建议：这本书不必自己导表 → 在 gate.json 里写 "oralSet": "' + probe.建议用预设.set + '"'));
    console.log('  ' + c.gray('  ' + probe.建议用预设.why));
    console.log('');
  }

  const derived = deriveOralTable(book.dir, probe);
  console.log(`  留下 ${c.bold(probe.kept.length)} 个词　不用 ${probe.absent.length} 个　太稀踢掉 ${probe.dropped.length} 个`);
  console.log(c.gray('  ' + derived.display));
  console.log('');
  console.log(`  逐章分布：最低 ${derived.分布.最低}　四分位 ${derived.分布.四分位}　中位 ${derived.分布.中位}　四分位上 ${derived.分布.四分位上}　最高 ${derived.分布.最高}`);
  console.log(`  导出阈值：hardFloor ${derived.hardFloor}　minPerK ${derived.minPerK}　单词上限 ${Math.round(derived.maxShare * 100)}%　${c.gray('(未经朱雀标定)')}`);
  if (derived.主导词?.length) {
    // 上限导得高时必须说清楚是谁顶上去的——71% 这种数字单摆着没人看得懂，
    // 也没人能判断它是"人物就这么说话"还是"作者在堆词"。
    console.log(c.gray('  单词上限 ' + Math.round(derived.maxShare * 100) + '% 是被这些词顶上去的：')
      + derived.主导词.map((x) => `${x.词}（领跑 ${x.领跑章数} 章）`).join('　'));
    console.log(c.gray('    自称/称谓长期占大头是人物，不是口癖。真要卡它，把这个词从 gate.json 的 oralMarkers 里删掉再探一次。'));
  }
  if (derived.整书提醒) console.log('\n  ' + c.yellow(derived.整书提醒));

  const guarded = probe.kept.filter((k) => k.guarded);
  if (guarded.length) console.log('\n  ' + c.gray('已验证的误伤，自动加了约束：') + guarded.map((k) => k.w + '→' + k.pattern).join('　'));
  if (probe.suspects.length) {
    console.log('  ' + c.yellow('疑似误伤（只报不改，请人看过再决定）：'));
    for (const s of probe.suspects) {
      console.log('    ' + s.w + ' ×' + s.hits + '　' + s.traps.map((t) => `${t.side === 'prev' ? '前' : '后'}接「${t.ch}」${Math.round(t.share * 100)}%　例：${t.例}`).join('　'));
    }
  }
  const amb = probe.kept.filter((k) => k.ambiguous);
  if (amb.length) console.log('  ' + c.gray('一词多义、留不留由你：') + amb.map((k) => k.w).join('　'));

  if (f.dry) { console.log('\n  ' + c.gray('--dry：没有写文件')); return; }
  const { path: gp } = writeGateOral(book.dir, probe, derived);
  console.log('\n  ' + c.green('已写入 ') + gp);
  console.log('  ' + c.gray('下次 novel gate 就会用这张表。想回默认表，把 gate.json 里的 oralMarkers 删掉。'));
}

async function trafficCmd(f, cfg) {
  const {
    fetchAllBooksTraffic,
    fetchBookTrafficDetail,
    readCachedTrafficOverview,
    formatTrafficDiagnosisMarkdown,
  } = await import('./traffic.mjs');

  const bookArg = f.book || f._[0] || '';
  if (bookArg) {
    const localBook = getBook(bookArg);
    const slug = localBook ? localBook.slug : '';
    const bookId = /^\d{15,22}$/.test(String(bookArg)) ? String(bookArg) : (localBook?.publish?.bookId || '');
    console.log(c.bold(`\n📈 番茄单书深度流量诊断 · ${localBook ? '《' + localBook.title + '》' : bookId}\n`) + hr());
    const detail = await fetchBookTrafficDetail({
      profilePath: f.profile || '',
      bookId,
      slug,
      days: Number(f.days) || 14,
      includeIncome: f['no-income'] ? false : true,
      onLog: (e) => console.log(c.gray('  [' + (e.level || 'info') + '] ' + e.msg)),
    });
    console.log('\n' + formatTrafficDiagnosisMarkdown(detail));
    return;
  }

  console.log(c.bold('\n📈 番茄全账号流量分析大盘\n') + hr());
  const data = f.cached
    ? (readCachedTrafficOverview() || await fetchAllBooksTraffic({ profilePath: f.profile || '', includeIncome: !f['no-income'], onLog: (e) => console.log(c.gray('  ' + e.msg)) }))
    : await fetchAllBooksTraffic({ profilePath: f.profile || '', includeIncome: !f['no-income'], onLog: (e) => console.log(c.gray('  ' + e.msg)) });

  const s = data.summary || {};
  console.log(`\n  📊 采集时间：${data.fetchedAt}`);
  console.log(`  📚 作品总数：${c.bold(s.totalBooks)} 本（连载 ${s.serializingBooks} / 完结 ${s.finishedBooks}）｜总字数 ${(s.totalWords / 10000).toFixed(1)} 万字`);
  console.log(`  🔥 昨日总阅读UV：${c.bold(c.green(s.totalDailyReaders))}｜14日在读总人数：${c.bold(c.cyan(s.totalActiveReaders14d))}｜单日加书架：${c.bold(s.totalShelfDaily)}`);
  if (s.totalYesterdayIncome || s.totalCumulativeIncome) {
    console.log(`  💰 活跃书昨日收益：${c.bold('¥' + s.totalYesterdayIncome.toFixed(2))}｜活跃书累计稿费：${c.bold('¥' + s.totalCumulativeIncome.toFixed(2))}`);
  }
  console.log(hr());
  console.log('  排名  书名                        状态    字数     昨日UV(环比)     14日在读  加架  读完率   昨日/累计收益       诊断分档与建议');
  console.log(hr());
  (data.books || []).forEach((b, idx) => {
    const nm = b.title.slice(0, 14).padEnd(14, '　');
    const st = b.status;
    const ww = ((b.words / 10000).toFixed(1) + 'w').padStart(7);
    const uv = `${b.dailyReaders}(${b.dailyReadersIncr}%)`.padStart(14);
    const act = String(b.activeReaders14d).padStart(8);
    const sh = String(b.shelfDaily).padStart(4);
    const cr = (b.completionRate + '%').padStart(7);
    const inc = b.totalIncome != null ? `¥${(b.yesterdayIncome || 0).toFixed(2)}/¥${b.totalIncome.toFixed(0)}`.padStart(16) : '              --';
    console.log(`  #${String(idx + 1).padStart(2, '0')}  ${nm}  ${st}  ${ww}  ${uv}  ${act}  ${sh}  ${cr}  ${inc}  ${b.diagnosis?.tier || ''} ${b.diagnosis?.primaryAction || ''}`);
  });
  console.log('');
}

// ============================================================================
// StoryAlter × Novel Studio 融合 CLI 子命令
// ============================================================================

async function alterCmd(f) {
  const { PRESET_ALTERS, loadBookAlter, saveBookAlter } = await import('./alter.mjs');
  const sub = f._[0] || 'show';
  if (sub === 'presets') {
    console.log(c.bold('\n🎭 内置写作分身预设（Soul / Brain / Body）\n') + hr());
    for (const [id, p] of Object.entries(PRESET_ALTERS)) {
      console.log(`  ${c.bold(c.cyan(id))}  — ${p.name}`);
      console.log(`    灵魂(Soul): ${p.soul.coreValues}｜${p.soul.emotionalTone}`);
      console.log(`    大脑(Brain): ${p.brain.conflictPattern}`);
      console.log(`    躯体(Body): ${p.body.proseStyle}`);
    }
    console.log('');
    return;
  }
  const b = getBook(f.book || f._[1]);
  if (!b) { console.log(c.red('请通过 --book <书名/slug> 指定书籍（或运行 novel alter presets 查看预设）')); process.exitCode = 1; return; }
  if (sub === 'set' || f.preset) {
    const presetId = f.preset || f._[2];
    const saved = saveBookAlter(b.dir, presetId);
    console.log(c.green(`✔ 已为《${b.title}》绑定写作分身：${saved.name} (${saved.id})`));
    return;
  }
  const cur = loadBookAlter(b.dir);
  if (!cur) {
    console.log(`《${b.title}》尚未绑定写作分身。可用 \`novel alter set --book "${b.title}" --preset shuangwen_blade\` 绑定。`);
    return;
  }
  console.log(c.bold(`\n🎭 《${b.title}》当前写作分身：${cur.name}\n`) + hr());
  console.log(JSON.stringify(cur, null, 2));
}

async function stateCmd(f) {
  const { loadCanonicalState, getCanonicalStateAsOf, commitStateChange, loadStateCommits, reviewStateCommit, rollbackStateCommit, syncQualityV2ToLedger } = await import('./quality_v2.mjs');
  const b = getBook(f.book || f._[1]);
  if (!b) { console.log(c.red('请通过 --book <书名/slug> 指定书籍')); process.exitCode = 1; return; }
  const sub = f._[0] || 'show';
  if (sub === 'asof') {
    const ch = Number(f.ch || f.chapter || f._[2] || 0);
    console.log(JSON.stringify(getCanonicalStateAsOf(b.dir, ch), null, 2));
    return;
  }
  if (sub === 'commits') {
    console.log(JSON.stringify(loadStateCommits(b.dir).slice(0, 20), null, 2));
    return;
  }
  if (sub === 'set' && f.layer && f.json) {
    const res = commitStateChange(b.dir, {
      layer: String(f.layer),
      scopeKey: f.scope ? String(f.scope) : '',
      patch: JSON.parse(String(f.json)),
      source: 'user_edit',
      reason: f.reason ? String(f.reason) : 'CLI update',
    });
    syncQualityV2ToLedger(b.dir);
    console.log(c.green(`✔ 已提交五层事实库更新 (${res.commit.status})`));
    return;
  }
  if (sub === 'approve' && f.id) {
    const res = reviewStateCommit(b.dir, String(f.id), 'approve');
    syncQualityV2ToLedger(b.dir);
    console.log(c.green(`✔ 已批准 commit ${res.commit.id}`));
    return;
  }
  if (sub === 'rollback' && f.id) {
    const res = rollbackStateCommit(b.dir, String(f.id));
    syncQualityV2ToLedger(b.dir);
    console.log(c.yellow(`↩ 已回滚 commit ${res.commit.id}`));
    return;
  }
  console.log(JSON.stringify(loadCanonicalState(b.dir), null, 2));
}

async function payoffsCmd(f) {
  const { loadPayoffLedger, addPayoffItem, updatePayoffItem, snoozePayoffItem, scanPayoffRisks, syncQualityV2ToLedger } = await import('./quality_v2.mjs');
  const b = getBook(f.book || f._[1]);
  if (!b) { console.log(c.red('请通过 --book <书名/slug> 指定书籍')); process.exitCode = 1; return; }
  const sub = f._[0] || 'list';
  if (sub === 'snooze' && f.id) {
    const item = snoozePayoffItem(b.dir, String(f.id), Number(f.by || f.delta || 1), Number(f.chapter || 0));
    syncQualityV2ToLedger(b.dir);
    console.log(c.yellow(`⏳ 已延后伏笔「${item.title}」回收窗口至第 ${item.expectedWindow.join('-')} 章`));
    return;
  }
  if (sub === 'add' && f.title) {
    const item = addPayoffItem(b.dir, {
      title: f.title,
      description: f.desc || '',
      setupChapter: f.chapter ? Number(f.chapter) : null,
      importance: f.importance ? Number(f.importance) : 3,
    });
    syncQualityV2ToLedger(b.dir);
    console.log(c.green(`✔ 已登记伏笔：${item.title} (${item.id})`));
    return;
  }
  if (sub === 'resolve' && f.id) {
    const item = updatePayoffItem(b.dir, String(f.id), { state: 'paid_off', payoffChapter: f.chapter ? Number(f.chapter) : null });
    syncQualityV2ToLedger(b.dir);
    console.log(c.green(`✔ 已标记伏笔回收：${item.title}`));
    return;
  }
  if (sub === 'scan') {
    const res = scanPayoffRisks(b.dir, Number(f.chapter || 0));
    console.log(`扫描完成：共 ${res.total} 条伏笔，临期 ${res.flaggedLate} 条，逾期 ${res.flaggedOverdue} 条。`);
    return;
  }
  console.log(JSON.stringify(loadPayoffLedger(b.dir), null, 2));
}

async function patchCmd(f) {
  const { createRepairTask, applyRepairTask, rollbackRepairTask, loadRepairTasks } = await import('./quality_v2.mjs');
  const b = getBook(f.book || f._[1]);
  if (!b) { console.log(c.red('请通过 --book <书名/slug> 指定书籍')); process.exitCode = 1; return; }
  const sub = f._[0] || 'list';
  if (sub === 'apply' && f.file && f.from !== undefined && f.to !== undefined) {
    const task = createRepairTask(b.dir, {
      chapterRelPath: String(f.file),
      issueSummary: String(f.reason || 'CLI 局部修复'),
      originalExcerpt: String(f.from),
      newExcerpt: String(f.to),
    });
    const out = applyRepairTask(b.dir, task.id);
    if (out.ok) console.log(c.green(`✔ 局部 Patch 已应用（模式=${out.matchMode}，快照=${out.snapshotId}）`));
    else console.log(c.red(`✖ Patch 应用失败：${out.error}`));
    return;
  }
  if (sub === 'rollback' && f.id) {
    const t = rollbackRepairTask(b.dir, String(f.id));
    console.log(c.yellow(`↩ 已回滚修复任务 ${t.id}`));
    return;
  }
  console.log(JSON.stringify(loadRepairTasks(b.dir), null, 2));
}

async function impactCmd(f) {
  const { scanDownstreamImpact, buildDownstreamFixPrompt } = await import('./impact.mjs');
  const b = getBook(f.book || f._[0]);
  if (!b) { console.log(c.red('用法：novel impact --book "书名" --ch 15 [--window 15] [--save] [--prompt]')); process.exitCode = 1; return; }
  const ch = Number(f.ch || f.chapter || f._[1] || 0);
  if (!ch) { console.log(c.red('请通过 --ch <章号> 指定要扫描下游冲突的章号')); process.exitCode = 1; return; }
  const rep = scanDownstreamImpact(b, {
    chapterNum: ch,
    window: f.window != null ? Number(f.window) : 15,
    saveReport: !!f.save,
  });
  if (!rep.ok) { console.log(c.red('✖ ' + rep.error)); process.exitCode = 1; return; }
  if (f.json) { console.log(JSON.stringify(rep, null, 2)); return; }
  if (f.prompt) { console.log(buildDownstreamFixPrompt(b, rep)); return; }
  console.log('\n' + rep.markdownReport);
  if (rep.savedFiles) console.log(c.green(`✔ 已落盘报告：${rep.savedFiles.markdown}`));
}

async function searchCmd(f) {
  const { searchBookHistory } = await import('./temporal_rag.mjs');
  const b = getBook(f.book || f._[0]);
  const q = String(f.q || f.query || f._[1] || '').trim();
  if (!b || !q) { console.log(c.red('用法：novel search --book "书名" --q "关键词" [--before 200] [--top 6]')); process.exitCode = 1; return; }
  const before = f.before != null ? Number(f.before) : Infinity;
  const res = searchBookHistory(b.dir, q, { beforeChapter: before, topK: Number(f.top || 6) });
  if (f.json) { console.log(JSON.stringify(res, null, 2)); return; }
  console.log(c.bold(`\n🧭 时序前文检索 · 《${b.title}》`) + c.gray(`（查询「${q}」｜截断 < ${res.beforeChapter ?? '全书'}｜已索引 ${res.indexedChapters} 章｜${res.elapsedMs}ms）\n`) + hr());
  if (!res.hits.length) { console.log(c.gray('  未命中相关历史片段。')); return; }
  for (const h of res.hits) {
    console.log(`  ${c.cyan(`第 ${String(h.num).padStart(3, '0')} 章`)} 《${h.title}》 ${c.gray(`[score=${h.score} | 命中:${h.matchedTerms.join('、')}]`)}`);
    console.log('    ' + h.excerpt.replace(/\r?\n+/g, ' ').slice(0, 140));
  }
  console.log('');
}

async function healthCmd(f) {
  const { getBookHealthReport } = await import('./quality_v2.mjs');
  const { bookStats } = await import('./books.mjs');
  const b = getBook(f.book || f._[0]);
  if (!b) { console.log(c.red('请通过 --book <书名/slug> 指定书籍')); process.exitCode = 1; return; }
  const st = bookStats(b);
  const rep = getBookHealthReport(b.dir, st.maxChapter || 0);
  console.log(c.bold(`\n🩺 《${b.title}》项目健康度（Quality v2）\n`) + hr());
  console.log(`  综合评分：${c.bold(rep.overallScore + ' / 100')}`);
  console.log(`  事实库覆盖：${rep.contextLayersFilled} / 5 层｜提交数：${rep.totalCommits}（待审 ${rep.pendingReviewCommits}）`);
  console.log(`  伏笔账本：共 ${rep.totalPayoffs} 条（待回收 ${rep.pendingPayoffs}｜逾期告警 ${rep.overduePayoffs}｜回收率 ${Math.round(rep.paidOffRate * 100)}%）`);
  console.log(`  待修复任务：${rep.pendingRepairs}｜最近快照：${rep.lastSnapshotAt || '无'}\n`);
}

async function simulateCmd(f) {
  const { buildPlotSimulationPrompt } = await import('./alter.mjs');
  const b = getBook(f.book || f._[0]);
  if (!b) { console.log(c.red('请通过 --book <书名/slug> 指定书籍')); process.exitCode = 1; return; }
  const prompt = buildPlotSimulationPrompt(b, {
    focusQuestion: f.question ? String(f.question) : '',
    chapterCount: f.chapters ? Number(f.chapters) : 5,
  });
  console.log(prompt);
}

async function cloneCmd(f) {
  const { buildBookClonePrompt } = await import('./alter.mjs');
  const sampleFile = f.file || f._[0];
  if (!sampleFile || !fs.existsSync(sampleFile)) {
    console.log(c.red('用法：novel clone --file <样书文本.txt> [--title 新书名] [--genre 题材]'));
    process.exitCode = 1; return;
  }
  const sampleText = fs.readFileSync(sampleFile, 'utf8');
  console.log(buildBookClonePrompt({
    sampleText,
    targetTitle: f.title ? String(f.title) : '',
    targetGenre: f.genre ? String(f.genre) : '',
  }));
}

async function learnFanqieCmd(f) {
  const { syncFanqieRules, loadFanqieRulesStatus } = await import('./fanqie_rules.mjs');
  if (f.status) {
    const st = loadFanqieRulesStatus();
    console.log(c.bold('\n📚 番茄官方规则知识库状态\n') + hr());
    console.log(`  最近同步：${st.updatedAt || '尚未同步'}${st.staleDays != null ? `（距今 ${st.staleDays} 天）` : ''}`);
    console.log(`  累计学习：${st.totalArticles} 篇（规范 ${st.counts.compliance}｜治理处罚 ${st.counts.governance}｜签约节奏 ${st.counts.policy}｜官方课堂 ${st.counts.craft}）`);
    console.log(`  摘要文件：${st.digestPath}\n`);
    return;
  }
  const r = await syncFanqieRules({
    profilePath: f.profile ? String(f.profile) : '',
    maxPages: f.pages ? Number(f.pages) : 2,
    force: Boolean(f.force),
    onLog: (e) => logLine(e.level || 'info', e.msg),
  });
  console.log(c.bold(`\n✅ 番茄规则同步完成：共 ${r.total} 篇（新增 ${r.newCount} 篇 / 刷新 ${r.fetched} 篇）`));
  console.log(c.gray(`   知识库摘要：${r.digestPath}\n`));
}
