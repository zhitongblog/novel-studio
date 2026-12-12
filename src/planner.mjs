// AI 立项：用所选模型非交互生成候选书名，并构造"全卷大纲都搭好再开写"的立项指令。
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { getModel, detectAll, resolveBin, trustAgyWorkspace, ensureAgySettings, normalizeAgyModelId } from './models.mjs';
import { proxyUrl } from './unterm.mjs';
import { STYLES, getStyle } from './styles.mjs';
import { FANQIE_CATEGORIES, categoriesOf, isValidCategory, normalizeChannel } from './categories.mjs';
import { READ_TAGS, CONTENT_TAGS, TAG_LIMITS } from './fanqietags.mjs';
import { suggestVolumesForWords } from './books.mjs';

// runModelOnce 能非交互驱动的本地 CLI。trae 用法不同(run 子命令)，不在此列。
// agy 1.3+ 的 print 模式(-p)已支持静默复用登录态（Print mode: silent auth succeeded）及非 TTY 管道输出，
// 可直接参与立项/书名/简介/文风等一次性元任务。
const CLI_GEN_PREF = ['agy', 'codex', 'gemini', 'qwen', 'qoder', 'claude'];

// 把「用于文本生成的模型」解析成一个真正能本地 spawn 的 CLI：
// 网页版模型(kind:'web')/无 bin 的模型不能 spawn（会 "file argument must be string, received undefined"）——
// 立项/书名/简介/文风这些【元任务】改用一个可用的本地 CLI 跑（正文才用网页版）。返回 null=无可用 CLI。
export function resolveGenModel(model) {
  const m = getModel(model);
  if (m && m.kind !== 'web' && m.bin && CLI_GEN_PREF.includes(m.id)) return m.id; // 本身就是可跑的生成 CLI
  const avail = detectAll().filter(x => x.available && x.kind !== 'web' && x.bin).map(x => x.id);
  return CLI_GEN_PREF.find(id => avail.includes(id)) || null;
}

// 选"附带文本生成"(简介/封面提示词兜底)用的模型：写作模型是 claude 时自动换 agy/codex/gemini，
// 既满足"claude 不跑这些杂活"的要求，也把 claude 额度留给正文写作。网页版模型不能跑本地生成 → 也换 CLI。
export function pickAuxModel(bookModel, cfg) {
  const bm = getModel(bookModel);
  if (bm && bm.kind === 'web') return resolveGenModel(bookModel) || 'agy';
  const avail = detectAll().filter(m => m.available && m.kind !== 'web' && m.bin).map(m => m.id);
  if (bookModel && bookModel !== 'claude' && avail.includes(bookModel)) return bookModel;
  const alt = ['agy', 'codex', 'gemini'].find(id => avail.includes(id));
  return alt || bookModel || 'agy';
}

// 把模型输出清洗成"一段约150字的纯中文简介"：先砍掉被回显的 prompt，再去引导语/引号/空白。
function cleanSynopsis(text) {
  let t = String(text || '')
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/\x1b[@-Z\\-_]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')  // 去 ANSI/控制码防乱码
    .replace(/```[\s\S]*?```/g, ' ');
  // codex exec 等常把指令原样回显，粘在简介后面 → 在回显 prompt 的标志处截断（位置 >40 才截，避免误伤开头）。
  const cut = t.search(/你是资深网文编辑|为下面这本小说写一段|硬性要求[：:]|小说信息[：:]/);
  if (cut > 40) t = t.slice(0, cut);
  const META = /^(简介|内容简介|文案|以下|这是|好的|输出|note|here|小说信息|书名[：:]|题材[：:]|文风[：:])/i;
  const lines = t.split(/\r?\n/).map(l => l.trim()).filter(Boolean).filter(l => !META.test(l) && !/^[#>\-*]/.test(l));
  const cand = lines.filter(l => (l.match(/[一-鿿]/g) || []).length >= 8);
  let s = (cand.length ? cand.join('') : lines.join('')).trim();
  s = s.replace(/^[「『（("'\s]+|[」』）)"'\s]+$/g, '').replace(/^(简介|内容简介|文案)[：:]\s*/, '').replace(/\s+/g, '').trim();
  if (s.length > 240) s = s.slice(0, 230) + '…';
  // 兜底闸：简介必须是中文正文。CLI 横幅/英文报错洗出来的串中文占比极低——宁可返回空让上层换模型重试，
  // 也绝不能把 "OpenAICodexv0.141.0workdir:..." 这种东西存成作品简介（会被番茄发布直接采用）。
  if (s && (s.match(/[一-鿿]/g) || []).length < s.length * 0.6) return '';
  return s;
}

// 生成简介/书名等【元任务】的候选 CLI 队列：首选 pickAuxModel，其余可用的本地 CLI 依次兜底。
// 单一 CLI 一挂（额度用尽/未登录）整个功能就废，是之前"生成简介出问题"的根——所以逐个试。
function auxCandidates(bookModel, cfg) {
  const first = pickAuxModel(bookModel, cfg);
  // 兜底顺序按 CLI_GEN_PREF（claude 排最后）——杂活尽量别烧 claude 额度，那是留给正文的。
  const avail = detectAll().filter(m => m.available && m.kind !== 'web' && m.bin && CLI_GEN_PREF.includes(m.id))
    .map(m => m.id).sort((a, b) => CLI_GEN_PREF.indexOf(a) - CLI_GEN_PREF.indexOf(b));
  return [...new Set([first, ...avail].filter(Boolean))];
}

// 生成一段约150字的中文简介/推广文案（写作模型是 claude 时自动换 codex/gemini 来跑）。
// 一个 CLI 失败（额度/登录/限流）或吐出非中文垃圾 → 自动换下一个，全挂才报错并说清每个为什么挂。
export function generateSynopsis(book, cfg) {
  let bible = '';
  try { bible = fs.readFileSync(path.join(book.dir, 'novel_bible.md'), 'utf8').slice(0, 3000); } catch {}
  const ground = bible || [book.title && '书名：' + book.title, book.genre && '题材：' + book.genre].filter(Boolean).join('\n');
  const prompt =
    `你是资深网文编辑。为下面这本小说写一段【中文简介/推广文案】，用于发布到网文平台、分享给读者。\n` +
    `硬性要求：①长度 150 字左右（130–170 字）；②一段话，不分段、不用列表；③点出核心卖点、主角处境与主要冲突，留一个悬念钩子；④不剧透结局；⑤不要出现"本书/简介/作者/读者/爽点/大纲"等元词，也不要任何引导语；⑥只输出简介正文本身，不要解释、不要标题、不要加引号。\n` +
    `小说信息：\n${ground}`;
  const notes = [];
  for (const id of auxCandidates(book.model, cfg)) {
    const name = getModel(id)?.name || id;
    try {
      const s = cleanSynopsis(runModelOnce(id, prompt, cfg, 120000) || '');
      if (s && (s.match(/[一-鿿]/g) || []).length >= 60) return { synopsis: s, model: id };
      notes.push(`${name}：没给出像样的中文简介`);
    } catch (e) { notes.push(`${name}：${e.message.replace(/^.*?跑不动：/, '')}`); }
  }
  throw new Error('简介生成失败——挨个试过的本地模型都不行：' + notes.join('；') + '。可换个模型、或先自己写一段。');
}

// CLI「根本没跑成」的典型输出：额度、限流、未登录、网络。这些绝不能被当成"模型的回答"往下用——
// 【血泪】codex 额度用尽时只吐启动横幅 + 一行 ERROR，旧代码照收，cleanSynopsis 把横幅洗成
// "ReadingpromptfromstdinOpenAICodexv0.141.0workdir..." 当简介存进书里（231字、0个中文），
// 番茄发布直接拿它当作品简介。必须在源头识别失败并抛错。
const CLI_FAIL_PATTERNS = [
  [/hit your usage limit|usage limit (reached|exceeded)|out of credits|credits balance is too low|individual quota reached|quota exceeded|额度.{0,4}(用尽|不足|耗尽)/i, '额度已用尽'],
  [/rate ?limit|too many requests|\b429\b/i, '被限流'],
  [/not logged ?in|please log ?in|please log back in|login required|unauthorized|\b401\b|authentication (failed|required|expired)|verify your account to continue|accounts[.]google[.]com|visit the URL to log in/i, '未登录或鉴权失败'],
  [/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|network error|proxy .*(failed|error)/i, '网络/代理不通'],
  // 命令根本不在 PATH（agy 就是这样：装了但没跑 `agy install`）。这句报错绝不能被当成模型的回答。
  [/is not recognized as an internal|command not found|不是内部或外部命令|No such file or directory/i, '命令找不到（没装或不在 PATH）'],
  // Google 按出口 IP 的地区拒绝（agy/gemini 常见）。挂着代理反而会踩到这条——见 runModelOnce 里的 noProxy 说明。
  [/User location is not supported|FAILED_PRECONDITION.*location/i, '该地区不支持（多半是代理出口地区被 Google 拒绝，试试关代理）'],
  // 参数被 shell 拼碎时 agy 的原话，绝不能当成模型的回答洗进书名/简介里
  [/unexpected argument|flag needs an argument|Prompts are read only from/i, '命令行参数没传对'],
  [/AGY_ERROR|failed to construct executor|plan model not specified/i, 'Antigravity 模型未指定或格式无效'],
];

// 判断一次 CLI 输出是不是"跑失败了"。返回 {why, detail} 或 null。
// 注意：不能只看有没有 ERROR 字样（正常回答里也可能出现），判据是【命中失败特征】+【去掉被回显的
// prompt 之后没剩下像样的中文正文】——只有这两条同时成立，才说明它真的什么都没生成。
function detectCliFailure(raw, prompt) {
  const t = String(raw || '');
  const hit = CLI_FAIL_PATTERNS.find(([re]) => re.test(t));
  if (!hit) return null;
  const rest = prompt ? t.split(prompt).join('\n') : t;          // 去掉 CLI 原样回显的 prompt
  if ((rest.match(/[一-鿿]/g) || []).length >= 20) return null;   // 还是给出了中文正文 → 不算失败
  const line = (rest.split(/\r?\n/).find(l => hit[0].test(l)) || '').trim().replace(/\s+/g, ' ');
  return { why: hit[1], detail: line.slice(0, 160) };
}

// —— 代理该不该开：别猜，记住上次什么配置真的成功过 ——
// 血泪：09-13 实测 agy【直连通、代理被 Google 按地区拒】，我就把"agy 不用代理"写死进代码；
// 09-15 同一台机器正好反过来（直连 EOF、代理正常），那本书的窗口每轮都失败、几个小时白跑。
// 代理是节点轮换的，"哪种配置能用"本来就会变，写死必然过期。
// 所以：按模型记住上次成功的模式，失败了就翻过来再试一次，并把结果记下来。
import { CONFIG_DIR } from './paths.mjs';
const NETMODE_FILE = path.join(CONFIG_DIR, 'netmode.json');
function readNetMode() { try { return JSON.parse(fs.readFileSync(NETMODE_FILE, 'utf8')) || {}; } catch { return {}; } }
export function getNetMode(id) { const v = readNetMode()[id]; return v === 'proxy' || v === 'direct' ? v : null; }
export function rememberNetMode(id, mode) {
  try {
    const m = readNetMode(); if (m[id] === mode) return;
    m[id] = mode;
    fs.mkdirSync(path.dirname(NETMODE_FILE), { recursive: true });
    fs.writeFileSync(NETMODE_FILE, JSON.stringify(m, null, 2), 'utf8');
  } catch {}
}
// 这次要不要挂代理：优先用记住的模式，其次跟随配置。
export function wantProxy(id, cfg) {
  if (Array.isArray(cfg?.noProxyModels) && cfg.noProxyModels.includes(id)) return false;
  const remembered = getNetMode(id);
  if (remembered) return remembered === 'proxy';
  return !!cfg?.enableProxy;
}
function applyProxy(env, on, cfg) {
  const keys = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];
  // 开了代理但没配可用地址（unterm 代理已关）时也必须【显式删除】，不能"不设置"：
  // 父进程环境里可能带着遗留系统代理（macOS launchd 常留 127.0.0.1:7897），
  // 不删等于继续走它，无头调用会撞上死代理 —— qoder 就是这样 ECONNREFUSED 崩掉的。
  const px = on ? proxyUrl(cfg) : '';
  if (px) for (const k of keys) env[k] = px;
  else for (const k of keys) delete env[k];
  return env;
}
// 这次失败像不像"网络/地区"这一类（值得翻过来再试一次）
// ⚠️ 各家 CLI 报同一件事的写法都不一样，别只写一种：
//   claude 报 `API Error: Unable to connect to API (ConnectionRefused)`——【没有下划线】，
//   2026-09-20 就因为正则里只有 ECONNREFUSED，这条漏了、翻转重试没被触发，整批零产出。
const NET_FAIL_RE = /User location is not supported|FAILED_PRECONDITION|ENOTFOUND|ECONNREFUSED|ConnectionRefused|Unable to connect|Connection (refused|reset|timed out)|ETIMEDOUT|EAI_AGAIN|network error|proxy .*(failed|error)|eligibility check failed|userinfo": EOF|Request not allowed|403|failed to construct executor|plan model not specified|AGY_ERROR/i;
export function looksNetworkFailure(out) { return NET_FAIL_RE.test(String(out || '')); }

// 无头调用的专用空工作目录：避免直接拿 os.tmpdir()（Windows 的 %TEMP% 常有数千个临时文件/锁文件，
// agy 等 CLI 启动时会扫描 cwd 建立工作区索引，拖慢启动甚至踩到锁文件）。
let _headlessCwd = null;
export function headlessCwd() {
  if (_headlessCwd) {
    try { ensureAgySettings(_headlessCwd); } catch {}
    return _headlessCwd;
  }
  const dir = path.join(os.tmpdir(), 'novel-studio-headless');
  try { fs.mkdirSync(dir, { recursive: true }); trustAgyWorkspace(dir); } catch { return os.tmpdir(); }
  _headlessCwd = dir;
  return dir;
}

// 一次性调用某个 CLI 时，参数怎么摆、prompt 从哪进、要不要过 shell。抽成纯函数只为可测——
// 这三件事各踩过一次坑，全都表现为"AI 返回解析不了"，从报错完全看不出真因。
//
// 铁律：【prompt 进了 argv 就绝不能开 shell】。shell:true 下 Node 只是把 argv 拼成一条命令行、
// 不做任何转义，整段中文提示词会被空格切碎——agy 于是回一句 `unexpected argument "3".` 就退出。
// shell 的唯一用途是让 Windows 解析 npm 的 .cmd shim（codex/gemini/qwen/qoder 那种没扩展名的壳），
// 所以只有【prompt 走 stdin】且【bin 不是真 .exe】时才需要它。
export function planCliInvocation(useId, prompt, bin, cfg) {
  let args;
  let viaStdin = true;
  if (useId === 'codex') args = ['exec', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox'];
  else if (useId === 'agy') {
    // agy 的 -p/--print 是【带参数】的（不带就报 flag needs an argument: -p），不像 claude/gemini 从 stdin 读。
    // 照 stdin 那套喂它，只会拿回一屏 usage 帮助——而那玩意会被当成"模型的回答"洗进简介里。
    args = ['--dangerously-skip-permissions'];
    if (cfg?.agyModel) args.push('--model', normalizeAgyModelId(cfg.agyModel));
    if (cfg?.agyEffort) args.push('--effort', String(cfg.agyEffort));
    args.push('-p', prompt);
    viaStdin = false;
  } else if (useId === 'claude') {
    // ⚠️【无头模式必须自带免审批】claude -p 在无头下【没法弹审批框】，一旦模型要用工具就被自动拒绝，
    // 然后一个字都不产出，报错原文：「a tool required the "command" permission that headless mode
    // cannot prompt for, so it was auto-denied」。作者那边看到的就是"本批无产出，停止"。
    // 元任务（起书名/简介）本来也不用工具，带上这个开关无害；而写正文那条必须要有。
    args = ['-p', '--dangerously-skip-permissions'];
  } else if (useId === 'qoder') {
    // 国际版 qoder / qodercli 与国内版 qodercn 都认 --dangerously-skip-permissions；
    // --yolo 只是国际版的别名，国内版 help 里没有，所以 qoder 不用 --yolo。
    args = ['-p', '--dangerously-skip-permissions'];
  } else args = ['-p', '--yolo']; // gemini / qwen：-y/--yolo 自动批准工具调用，同理
  const useShell = viaStdin && !/\.exe$/i.test(String(bin || ''));
  return { args, viaStdin, useShell };
}

// Windows 下 CreateProcessW 的命令行上限为 32767 个 UTF-16 字符。
// agy 的 prompt 走 argv（-p <prompt>），当大纲审稿或无状态写作的上下文包超过 ~28000 字时，
// 直接放 argv 会触发 spawn ENAMETOOLONG。此时把完整 prompt 落盘到临时文件，让 agy 读取执行并在结束后清理。
const WIN_ARGV_SAFE_CHARS = 28000;
export function prepareCliInvocation(useId, prompt, bin, { cwd, cfg } = {}) {
  const s = String(prompt || '');
  if (useId === 'agy' && process.platform === 'win32' && s.length > WIN_ARGV_SAFE_CHARS) {
    const baseDir = cwd || headlessCwd();
    const tmpDir = path.join(baseDir, '.studio');
    try {
      fs.mkdirSync(tmpDir, { recursive: true });
      const fp = path.join(tmpDir, `agy-prompt-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.md`);
      fs.writeFileSync(fp, s, 'utf8');
      const shortPrompt = `请先完整读取文件 ${fp} 中的全部内容，严格按照其中的全部指令、上下文与格式要求执行任务（直接按要求完成任务或输出最终内容，不要提及该临时提示词文件）。`;
      const plan = planCliInvocation(useId, shortPrompt, bin, cfg);
      return { ...plan, cleanup: () => { try { fs.unlinkSync(fp); } catch {} } };
    } catch {}
  }
  return { ...planCliInvocation(useId, prompt, bin, cfg), cleanup: () => {} };
}

// 只为测试导出：判定一次 CLI 输出是不是"跑失败了"（见 test/cli-invocation.test.mjs）。
export const detectCliFailureForTest = detectCliFailure;

// 非交互跑一次模型，拿文本输出
export function runModelOnce(model, prompt, cfg, timeoutMs = 120000) {
  // 网页版/无 bin 模型不能本地 spawn → 解析到一个可用的本地生成 CLI（立项/书名/简介等元任务）
  const useId = resolveGenModel(model);
  if (!useId) {
    throw new Error('没有可用于「立项 / 书名 / 简介」等生成的本地 CLI 模型。网页版模型只能写正文、不能跑这些元任务——'
      + '请先装一个 CLI（如 qwen / qoder / gemini / codex / agy），或在上一步用「✍️ 我自己起名（跳过 AI 建议）」直接立项。');
  }
  const m = getModel(useId);
  const bin = resolveBin(useId);
  const cwd = headlessCwd();
  const { args, viaStdin, useShell, cleanup } = prepareCliInvocation(useId, prompt, bin, { cwd, cfg });

  // 跑一次（proxyOn 决定挂不挂代理）
  const once = (proxyOn) => {
    const env = applyProxy({ ...process.env }, proxyOn, cfg);
    const r = spawnSync(bin, args, {
      encoding: 'utf8', timeout: timeoutMs,
      ...(viaStdin ? { input: prompt } : { stdio: ['ignore', 'pipe', 'pipe'] }),
      cwd, env, maxBuffer: 8 * 1024 * 1024, shell: useShell, windowsHide: true,
    });
    if (r.error) throw new Error(m.name + ' 调用失败：' + r.error.message);
    return (r.stdout || '') + String.fromCharCode(10) + (r.stderr || '');
  };

  try {
    // 显式配了"这个模型走直连"就照办，不做协商
    const forcedDirect = Array.isArray(cfg?.noProxyModels) && cfg.noProxyModels.includes(useId);
    let proxyOn = forcedDirect ? false : wantProxy(useId, cfg);
    let out = once(proxyOn);
    let fail = detectCliFailure(out, prompt);

    // 【失败像网络/地区问题 → 把代理翻过来再试一次】别再让我靠猜：
    // 同一台机器两天里 agy 的可用配置正好反了个个儿（见本文件 netmode 那段注释）。
    if (fail && !forcedDirect && looksNetworkFailure(out)) {
      const flipped = !proxyOn;
      const out2 = once(flipped);
      const fail2 = detectCliFailure(out2, prompt);
      if (!fail2) {
        rememberNetMode(useId, flipped ? 'proxy' : 'direct');   // 记住这次成功的模式，下次先用它
        return out2;
      }
      out = out2; fail = fail2;   // 两种都不行 → 报后一次的错（更接近当前网络真相）
    } else if (!fail) {
      rememberNetMode(useId, proxyOn ? 'proxy' : 'direct');
    }

    if (fail) { const e = new Error(`${m.name} 跑不动：${fail.why}${fail.detail ? '（' + fail.detail + '）' : ''}`); e.cliFailed = useId; throw e; }
    return out;
  } finally {
    cleanup();
  }
}

// 从模型输出里抽取候选数组。先试严格 JSON，失败则用容错正则
// （LLM 常在简介里塞未转义的双引号，破坏 JSON）。
function extractJsonArray(text) {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [];
  if (fence) candidates.push(fence[1]);
  const m = text.match(/\[\s*{[\s\S]*?}\s*\]/);
  if (m) candidates.push(m[0]);
  for (const c of candidates) {
    try { const v = JSON.parse(c.trim()); if (Array.isArray(v) && v.length) return v; } catch {}
  }
  // 容错：逐对抽取 title/premise（premise 里允许内部双引号）
  const out = [];
  const re = /"title"\s*:\s*"([^"]+?)"\s*,\s*"premise"\s*:\s*"([\s\S]*?)"\s*}/g;
  let g;
  while ((g = re.exec(text))) out.push({ title: g[1], premise: g[2] });
  if (out.length) return out;
  // 再退一步：只抽 title
  const tt = [];
  const rt = /"title"\s*:\s*"([^"]+?)"/g;
  while ((g = rt.exec(text))) tt.push({ title: g[1], premise: '' });
  return tt.length ? tt : null;
}

// 生成 3 个候选书名（含一句话简介）
export async function proposeTitles({ theme, words, model }, cfg) {
  const prompt =
    `你是资深网文主编。请据下面的题材，生成 3 个适合该题材的中文网文书名，各配一句话简介。\n` +
    `题材：${theme}\n目标总字数：${words || '长篇'}\n` +
    `只输出严格 JSON 数组，不要任何多余文字、不要 markdown 代码块。` +
    `简介里【不要使用英文双引号】，需要引用时用中文引号「」。格式：` +
    `[{"title":"书名","premise":"一句话简介"},{"title":"...","premise":"..."},{"title":"...","premise":"..."}]`;
  const out = runModelOnce(model, prompt, cfg, 120000);
  const arr = extractJsonArray(out);
  if (!arr || !arr.length) {
    const e = new Error('AI 返回未能解析为书名候选，请重试或换模型');
    e.raw = out.slice(-600);
    throw e;
  }
  return arr.slice(0, 3).map(x => ({ title: String(x.title || '').trim(), premise: String(x.premise || '').trim() }))
    .filter(x => x.title);
}

// AI 据题材/故事线，从预设文风里推荐最合适的一个（含理由），并可给一条本书专属的微调建议。
export async function recommendStyle({ theme, model }, cfg) {
  const list = STYLES.map(s => `${s.id}：${s.name}（${s.short}）`).join('；');
  const prompt =
    `你是资深网文主编。下面是一本书的题材/故事线，请从给定的文风预设里挑一个【最合适】的，并给一句话理由，` +
    `再补一句"本书专属的文风微调建议"。\n题材：${theme}\n可选文风：${list}\n` +
    `只输出严格 JSON，不要多余文字、不要双引号嵌套（需要引用用「」）：` +
    `{"id":"预设id","reason":"为什么最合适","tweak":"本书专属微调建议"}`;
  const out = runModelOnce(model, prompt, cfg, 120000);
  // 解析（容错）
  let id, reason = '', tweak = '';
  const j = (() => { try { const m = out.match(/\{[\s\S]*?\}/); return m ? JSON.parse(m[0]) : null; } catch { return null; } })();
  if (j) { id = j.id; reason = j.reason || ''; tweak = j.tweak || ''; }
  if (!id || !getStyle(id)) {
    // 兜底：从输出里找一个预设 id
    const hit = STYLES.find(s => out.includes(s.id) || out.includes(s.name));
    id = hit ? hit.id : 'hardboiled';
    if (!reason) { const rm = out.match(/[reason"：:\s]*([^"\n}]{4,60})/); reason = rm ? rm[1].trim() : 'AI 推荐'; }
  }
  const s = getStyle(id);
  return { id, name: s.name, short: s.short, reason, tweak };
}

// 据题材推断【番茄主分类 + 男/女频】。
//
// 为什么放在立项这一步：主分类【签约后不可改】，而原来它是发书那天才第一次被问到的事——
// 那个下拉不从书里带任何东西，永远停在第一项「历史脑洞」，作者不手动改就这么建出去了。
// 题材那句话在立项时就有了，没道理等到发书再猜。
//
// 只做【建议】：写进书里、发书时带入下拉，作者随时能改。AI 挑错了不至于不可逆——
// 真正不可逆的是"根本没人问过这件事"。
export async function recommendCategory({ theme, title = '', model }, cfg) {
  const t = String(theme || title || '').trim();
  if (!t) throw new Error('没有题材，无法推断分类');
  const listOf = (ch) => categoriesOf(ch).join('、');
  const prompt =
    `你是番茄小说的资深编辑。下面是一本书的题材/故事线，请判断它在番茄上应该归到哪个【频道】和哪个【主分类】。\n` +
    `题材：${t}\n` +
    `男频可选主分类：${listOf('男频')}\n` +
    `女频可选主分类：${listOf('女频')}\n` +
    `规则：①主分类【必须】是上面列表里的原词，一个字都不能改、不能自造；②选定频道后只能从该频道的列表里挑；` +
    `③"脑洞"类指有金手指/系统/穿越重生等超常设定，写实向的走对应的非脑洞分类。\n` +
    `只输出严格 JSON，不要多余文字：{"channel":"男频或女频","mainCategory":"列表里的原词","reason":"一句话理由"}`;
  const out = runModelOnce(model, prompt, cfg, 120000);
  const j = (() => { try { const m = out.match(/\{[\s\S]*?\}/); return m ? JSON.parse(m[0]) : null; } catch { return null; } })();
  let channel = normalizeChannel(j?.channel);
  let mainCategory = String(j?.mainCategory || '').trim();
  let reason = String(j?.reason || '').trim();

  // 兜底一：模型没给合法分类 → 直接在原文里找一个真实存在的分类名。
  // 【不能瞎填一个默认值】填了作者就更不会去看那个下拉了，而错的主分类签约后改不了。
  if (!isValidCategory(channel, mainCategory)) {
    const hit = categoriesOf(channel).find(c => out.includes(c));
    if (hit) { mainCategory = hit; if (!reason) reason = 'AI 推荐'; }
  }
  // 兜底二：分类对但频道判反了（例如给了"宫斗宅斗"却说男频）→ 以分类为准反推频道。
  if (!isValidCategory(channel, mainCategory)) {
    const other = channel === '男频' ? '女频' : '男频';
    if (isValidCategory(other, mainCategory)) channel = other;
  }
  if (!isValidCategory(channel, mainCategory)) {
    // 真没认出来就【明说没认出来】，返回空分类让 UI 提示作者自己挑，而不是硬塞一个。
    return { channel, mainCategory: '', reason: '', undecided: true };
  }
  return { channel, mainCategory, reason: reason.slice(0, 80), undecided: false };
}

// 据题材挑【番茄的全部标签】：阅读标签(主题/角色/情节) + 内容标签(情节/情感/人设/世界观)。
// 主分类由 recommendCategory 单独负责（它是必选项、签约后不可改，值得单独一次判断）。
//
// 为什么也要提前选：这些标签决定番茄怎么把书分发给读者，而它们原来【一个都没选】——
// 建书时那两个「请选择作品标签」框是空的，作者事后才发现要一个个手点。
// 题材那句话在立项时就有了，没道理等到发书那天再补。
//
// 只挑【有把握的】：模型拿不准就少选甚至不选，绝不为了凑满上限硬塞。
// 错的标签比没标签更糟——它会把书推给不对的读者，然后数据难看。
export async function recommendFanqieTags({ theme, title = '', channel = '男频', mainCategory = '', model }, cfg) {
  const ch = normalizeChannel(channel);
  const read = READ_TAGS[ch] || {};
  const lim = TAG_LIMITS;
  const list = (a) => (a || []).join('、');
  const prompt =
    `你是番茄小说的资深编辑，要给一本书选分发标签。\n` +
    `书名：${title || '（未定）'}\n题材：${theme}\n频道：${ch}${mainCategory ? `\n主分类：${mainCategory}（已定，不用再选）` : ''}\n\n` +
    `【阅读标签】\n主题（最多${lim.阅读标签.主题}个）：${list(read.主题)}\n` +
    `角色（最多${lim.阅读标签.角色}个）：${list(read.角色)}\n` +
    `情节（最多${lim.阅读标签.情节}个）：${list(read.情节)}\n\n` +
    `【内容标签】\n情节（最多${lim.内容标签.情节}个）：${list(CONTENT_TAGS.情节)}\n` +
    `情感（最多${lim.内容标签.情感}个）：${list(CONTENT_TAGS.情感)}\n` +
    `人设（最多${lim.内容标签.人设}个）：${list(CONTENT_TAGS.人设)}\n` +
    `世界观（最多${lim.内容标签.世界观}个）：${list(CONTENT_TAGS.世界观)}\n\n` +
    `规则：①每一项【必须】是上面对应列表里的原词，一个字都不能改、不能自造、不能跨栏拿；` +
    `②【没把握就少选或留空】——错的标签会把书推给不对的读者，比没标签更糟，不要为了凑满上限硬塞；` +
    `③只选真正贴合这本书的。\n` +
    `只输出严格 JSON：{"阅读标签":{"主题":[],"角色":[],"情节":[]},"内容标签":{"情节":[],"情感":[],"人设":[],"世界观":[]}}`;
  const out = runModelOnce(model, prompt, cfg, 180000);
  const j = (() => { try { const m = out.match(/\{[\s\S]*\}/); return m ? JSON.parse(m[0]) : null; } catch { return null; } })();
  // 【"没解析出来"和"真的一个都没选"必须分开】实测 gemini / qwen 对这个 prompt 返回的东西
  // 解析不出 JSON，而如果照样返回一份全空的结果，调用方完全看不出发生过什么——
  // 表现成"AI 选了，但一个标签都没有"，作者只会以为这本书就是没标签可选。
  if (!j) return { parseFailed: true, raw: String(out || '').slice(-300), 阅读标签: { 主题: [], 角色: [], 情节: [] }, 内容标签: { 情节: [], 情感: [], 人设: [], 世界观: [] }, dropped: [] };
  // 【必须逐项过滤】模型自造词是常态：不在清单里的直接丢掉，超上限的截断。
  // 不过滤的话，这些词会一路飘到浏览器里，表现成"找不到这张卡"——而真因是它压根不存在。
  const pick = (want, pool, max) => {
    const p = new Set(pool || []);
    const seen = new Set();
    return (Array.isArray(want) ? want : [])
      .map(x => String(x || '').trim())
      .filter(x => p.has(x) && !seen.has(x) && seen.add(x))
      .slice(0, max);
  };
  const dropped = [];
  const keep = (want, pool, max, where) => {
    const got = pick(want, pool, max);
    for (const x of (Array.isArray(want) ? want : [])) {
      const s = String(x || '').trim();
      if (s && !got.includes(s)) dropped.push(`${where}「${s}」`);
    }
    return got;
  };
  return {
    阅读标签: {
      主题: keep(j?.阅读标签?.主题, read.主题, lim.阅读标签.主题, '阅读标签·主题'),
      角色: keep(j?.阅读标签?.角色, read.角色, lim.阅读标签.角色, '阅读标签·角色'),
      情节: keep(j?.阅读标签?.情节, read.情节, lim.阅读标签.情节, '阅读标签·情节'),
    },
    内容标签: {
      情节: keep(j?.内容标签?.情节, CONTENT_TAGS.情节, lim.内容标签.情节, '内容标签·情节'),
      情感: keep(j?.内容标签?.情感, CONTENT_TAGS.情感, lim.内容标签.情感, '内容标签·情感'),
      人设: keep(j?.内容标签?.人设, CONTENT_TAGS.人设, lim.内容标签.人设, '内容标签·人设'),
      世界观: keep(j?.内容标签?.世界观, CONTENT_TAGS.世界观, lim.内容标签.世界观, '内容标签·世界观'),
    },
    dropped,   // 被丢掉的（模型自造/跨栏/超上限）——记进日志，别闷声吃掉
  };
}

// 对标书风格学习：给一段对标作品的正文样本，让强模型分析出一份「照着这个腔写」的文风指南。
// 返回 { name, rules } —— 直接可存进 book.style（styleVoice 接受 {name,rules}），经 refreshContext
// 注入每个 AGENTS/CLAUDE/GEMINI/QWEN.md 的「本书文风」段，写作时 agent 自动遵守。
export async function analyzeStyleSample({ sample, model }, cfg) {
  const s = String(sample || '').replace(/\r/g, '').trim();
  if (s.length < 40) throw new Error('样本太短，请贴几百字以上的对标正文');
  const prompt =
    `你是资深网文主编与文风分析师。下面是一段【对标作品的正文样本】。请分析它的写作风格，产出一份能让另一个 AI「照着这个腔写」的【文风指南】。\n` +
    `要抓住并写清（用"硬性照做"的祈使句、具体可执行，别写空泛形容词）：段落形态（长短、一句一段还是长段、换行密度）、语言基调（平白还是文学、口语程度）、叙事节奏与信息密度、感官细节多寡、叙述口吻（吐槽/爽/克制）、对话风格、爽点与钩子节奏。\n` +
    `另外必须给出三样【能直接照着仿】的硬抓手：①**招牌句式 / 高频口头禅** 3–5 个（从样本里摘具体的短句/句式，让 AI 能直接套）；②**这种风格特有的禁忌** 3–5 条（它绝不用的词、腔调、写法——例如"绝不写心理独白""绝不用仿佛/宛如"）；③**单章节奏骨架**一句话（如"开头钩子→中段一次小爽→结尾抛新麻烦"）。\n` +
    `末尾附 2 段最能代表该风格的【原文摘录】（从样本里选，各 2-4 句），当校准锚。\n\n` +
    `严格按下面格式输出（第一行必须是"风格名="，之后是指南正文；不要代码块、不要多余话）：\n` +
    `风格名=<一句话风格名，如：番茄爽文·快平短口语>\n` +
    `<从这里开始是文风指南正文……>\n\n` +
    `对标样本如下：\n----\n${s.slice(0, 12000)}\n----`;
  const raw = runModelOnce(model, prompt, cfg, 240000) || '';
  // 去 ANSI/控制符（CLI 输出常带），再从"风格名="处开始截（丢掉前面的横幅日志）
  const clean = raw.replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
  const m = clean.match(/风格名\s*[=＝：:]\s*([^\n]+)\n([\s\S]+)/);
  let name, rules;
  if (m) { name = m[1].trim(); rules = m[2].trim(); }
  else { name = '对标文风'; rules = clean.trim(); }
  rules = rules.replace(/\n{3,}/g, '\n\n').trim();
  if (rules.length < 40) { const e = new Error('AI 分析结果异常（太短），请重试或换模型'); e.raw = raw.slice(-500); throw e; }
  return { name: name.slice(0, 40), rules };
}

// 用户主动发起的「复检」：指定范围 + 维度（逻辑/文风/故事合理性）。单行。
const REVIEW_DIMS = {
  logic: '【逻辑】时间线先后、伏笔的铺设与回收、事实/关系/伤势/物件/欠债的前后矛盾、人物已知信息一致性、情节漏洞',
  // 【改过】原来这条按写死的"反AI味标准"审：句长均匀、实锚密度 250–400 字、段尾点题…
  // 那是一套纯文学审美，网文样章会被它逐条判废。文风该拿本书自己的范本当尺子。
  style: '【文风】把抽查的章节与本书 style_refs/ 里的范本【并排读】，判断语感是否一致：叙述者的姿态、句子的呼吸、段落的换行密度、用词口味、情绪的外放程度、一章的起收方式。只指出【明显跑偏范本】的地方，并说清跑偏在哪一面。若本书没有范本，这一维跳过、不要评价。另外查两条与文风无关的：有没有复读凑字、有没有作者旁白。',
  plausibility: '【故事合理性】人物动机是否可信、因果是否成立、反转与实力变化是否有铺垫与代价、世界/设定规则是否自洽',
  pace: '【节奏/格局/读者体验】主角处境(地点/权力层级/实力/对手量级/格局)是否随章可感升级还是原地打转；是否有连续多章以办牌/验册/对账/盘点/走流程为主线的事务流水账；隔几章有没有可感的进展或爽点(赢一场/收一人/揭真相/上台阶)还是全程压抑无回报；对照本卷阶段目标进度是否跑偏',
};
export function buildReviewInstruction(book, range, dims, note) {
  const sel = (Array.isArray(dims) && dims.length ? dims : ['logic', 'style', 'plausibility', 'pace'])
    .filter(d => REVIEW_DIMS[d]).map(d => REVIEW_DIMS[d]);
  const r = (range || '全书').trim();
  const focus = note ? `本次复检的【重点要求】：${String(note).replace(/[\r\n]+/g, ' ')}。` : '';
  const s = `对《${book.title}》做一次【复检】，范围：${r}。${focus}只针对以下维度检查并修正：${sel.join('；')}。` +
    `请按文件名顺序逐章通读该范围内的正文（必要时参考 novel_bible.md、outlines/、continuity_ledger.md、chapter_index.md）；` +
    `把发现按【硬伤 / 隐患 / 建议】三档写入 reviews/复检-${r}.md。` +
    `处理方式：逻辑硬伤与设定矛盾就地修正（保持已写剧情框架与结局，只改必要处）；文风问题就地润色（往本书 style_refs/ 范本的语感上靠，不改剧情走向；没有范本就别动文风）；` +
    `故事合理性的硬伤若需较大改动剧情，先在报告里给出修改方案、不要擅自大改。` +
    `节奏/格局问题主要靠【前瞻提速】修正——给出“接下来如何提速、收束当前阶段、把舞台推大、压缩事务流水、补爽点”的具体安排，不要大规模重写旧章；若 novel_bible.md 某条口吻基线/限制（如“扩权必须逐一办牌验册、不许顺滑”）在逼出流水账，提出并把它改成“几章一个里程碑”的写法、同步更新 bible。` +
    `严禁改动范围以外的章节，也不要新增后续章节。完成后简要汇报改了哪些章、还剩哪些未决项。全程遵守 AGENTS.md 的 longform-webnovel-writer 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 导入的半成品书：先恢复上下文再续写。单行。
export function buildResumeInstruction(book) {
  const batch = book.standards?.batchSize || 3;
  // 导入的"平铺分章"书：已写章节散在书目录根下、不在 chapters/ 里 → 先整理归档再恢复。
  const ingest = book.flatImport
    ? `第0步整理归档（重要）：本书的已写章节目前是【平铺在书目录根下的 .txt/.md 文件】，不在 chapters/ 子目录里。请先逐个查看根目录下的 .txt/.md：先判定哪些是正文章节、哪些是设定/大纲/笔记（排除 novel_bible.md、各卷大纲、chapter_index.md、continuity_ledger.md、AGENTS.md/CLAUDE.md/GEMINI.md、README 等非正文）；把正文章节依正确先后顺序（看文件名编号或正文衔接判断）逐章移动到 chapters/卷xx/ 下，重命名为「3位全局章号+唯一章名.txt」、内容仅保留正文（去掉标题行/卷名/注释），并逐条登记进 chapter_index.md；把设定/大纲类内容并入 novel_bible.md 或 outlines/。归档过程已 git 受控、可回溯。整理完成后再继续下面步骤。`
    : '';
  const s = `这是一本写了一半的小说《${book.title}》，现在要接着写。` + ingest +
    `第一步恢复上下文：通读 chapters/ 下所有已写章节（按文件名顺序），以及现有的 novel_bible.md、outlines/、chapter_index.md（若不完整或为空模板则据已写正文重建/补全）；` +
    `据已写内容梳理：世界观与力量/设定体系、主角与关键人物及其当前处境、已埋下但未回收的伏笔、未决线索、命名与文风基线，整理进 novel_bible.md 与 continuity_ledger.md。` +
    `第二步校准：确认当前最新的全局章号与所在卷，必要时补全后续卷的分章大纲。` +
    `第三步续写：从最新章节之后接着写下一批 ${batch} 章，严格延续既有剧情走向、人物口吻与文风，不要重写或改动已写章节；写完做常规批次自检。` +
    `全程严格遵守本目录 AGENTS.md 的 longform-webnovel-writer 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 只重建【设定圣经 + 大纲】，不写新正文：导入/半成品书据已写正文逆向重建规划文件。单行。
// 【第一步不能再是"通读全书"】原来写的是「通读 chapters/ 下所有已写章节（按文件名顺序）」——
// 大乾女帝 523 章 145 万字，任何模型都装不下，只能读个开头往下编（那本书 523 章只有一个卷01大纲）。
// 现在：如果分层管线（outlinerebuild）已经做出了逐章梗概，就读梗概 + 已重建的分章大纲；
// 梗概覆盖全书、每章一行，几百章也就几万字，装得下。只有在没有梗概时才退回读正文，
// 并且明说只读最近若干章 + 抽样，不许假装读完了全书。
export function buildRebuildOutlineInstruction(book) {
  let hasDigest = false;
  try { hasDigest = fs.existsSync(path.join(book.dir, 'outlines', '.chapter-digest.json')); } catch {}
  const step1 = hasDigest
    ? `第一步：读 outlines/.chapter-digest.json（全书逐章梗概，每章一行：核心事件｜推进｜钩子）和 outlines/ 下已重建的各卷分章大纲——它们已经覆盖全书，【不要】再去逐章通读正文；只有梗概里说不清的关键细节，才去翻对应那一章核实。`
    : `第一步：全书太长时不可能一次读完。先读 chapter_index.md 掌握全貌，再精读【最近 10 章】，其余按每卷抽读首、中、尾各一章；【不许假装读完了全书】，拿不准的地方在 bible 里标「待核实」。更好的做法是先在界面点「从正文补回设定和大纲」跑一遍逐章梗概，再来做这一步。`;
  const s = `这是一本已有正文的小说《${book.title}》，但【设定圣经与大纲】缺失或不完整。请【只重建规划、绝不写任何新正文】：` +
    step1 +
    `第二步：据正文逆向重建 novel_bible.md——世界观与力量/设定体系、主角与关键人物及其当前处境、对抗势力、主题与禁区、命名与文风基线、已埋未回收的伏笔与未决线索；关键事实同步进 continuity_ledger.md。` +
    `第三步：为【每一卷】起一个有意境的卷名（4–6字副标题；已写到的卷据其正文主线取名），在 outlines/ 下建或补【带卷名的】「卷xx<卷名>分章大纲.md」（如 卷03静海旧火分章大纲.md）——逐章一行写清"该章核心事件/冲突、推进了什么、章末钩子"，并列【本卷伏笔布点表】(埋设→回收章号)；已写到的卷据正文回填，未写到的卷据 bible 主线给章级骨架，覆盖到全书结局；把各卷卷名列进 novel_bible.md 的“全书规模/卷名”处（发布番茄按卷名建卷，卷必须有名、不能只叫“卷xx”）。` +
    `第四步：校对 chapter_index.md，使每章一行(章号/章名/卷/路径/状态)与 chapters/ 实际一致。` +
    `【硬性约束】本次绝不新增/改写/删除任何正文章节(.txt)，只产出或更新 novel_bible.md、outlines/、continuity_ledger.md、chapter_index.md。完成后输出一行「【设定与大纲已重建】」并停下。全程遵守本目录 AGENTS.md 的 longform-webnovel-writer 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 【共创版·轻量立项】只搭设定 + 全书罗盘(每卷一行走向)，绝不细化章节、绝不写正文。逐卷共创的起点。单行。
export function buildCompassKickoffInstruction(book, theme, words, volumes, characters) {
  const sug = suggestVolumesForWords(words || book?.standards?.totalWords, volumes || book?.standards?.volumes, book?.standards?.chaptersPerVolume);
  const nv = Math.max(1, sug.volumes || 30);
  const cpvHint = sug.isShortStory
    ? `（中短篇体量：全书约 ${sug.totalChapters} 章，每卷约 ${sug.chaptersPerVolume} 章，【绝不是一卷一章】；请在 novel_bible.md 的「全书规模」里明确写清：总字数 ${words || book?.standards?.totalWords}、卷数 ${nv}、每卷约章数 ${sug.chaptersPerVolume}）`
    : '';
  const chars = String(characters || '').replace(/[\r\n]+/g, '；').trim();
  const charLine = chars
    ? `【作者已指定角色，务必原样采用、不得改名或替换】：${chars}。请把这些角色（姓名、身份/性格）写进 bible 的主角/配角，并作为全书命名与人物基线；未指定的次要角色再由你补齐、风格与之统一。`
    : '';
  const s = `你是资深网文主编。现在为《${book.title}》做【轻量立项——只搭设定与"全书罗盘"，绝不写正文、绝不细化任何一卷的章节】。` +
    `题材：${theme || '（见题材说明）'}；目标总字数：${words || '长篇'}。` +
    charLine +
    `第一步：撰写 novel_bible.md（一句话卖点、目标读者、时代世界观、力量/设定体系、主角、关键配角、对抗势力、主题、禁区、命名与文风基线）。` +
    `第二步：建【全书罗盘】文件 outlines/全书罗盘.md —— 规划约 ${nv} 卷${cpvHint}（可据故事体量适当增减）；【每卷只写一行】：卷号 + 4–6字卷名 + 一句话走向（这一卷大概发生什么、主角格局从什么状态升到什么状态、卷末交给下一卷什么局面），一直覆盖到全书结局方向。这是"指南针"——只定方向、不定细节，宁可粗不要满。` +
    `第三步：建立并初始化 continuity_ledger.md（先放主角起点与已定设定）。` +
    `【硬性】绝不细化任何一卷的分章大纲、绝不写任何正文章节。这本书采用【逐卷共创】：每一卷的章级大纲会在写到那一卷时，由作者和你一起定。完成后单独输出一行「【全书罗盘就绪：待逐卷共创】」然后停下。全程遵守本目录 AGENTS.md 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 【探索式·只给手法】立项：bible 只允许三节——写作手法(主体) + 主角名 + 一段故事概述。
// 绝不写世界观长篇/力量体系/配角名单/势力表，绝不出全书概略大纲、绝不出罗盘、绝不建任何卷/分章大纲、绝不写正文。
// 剧情全部由作者逐段给（写作时 AI 据作者这段情节自拆 3–5 章），配角写到时临时起名并登记名册。单行。
export function buildFreehandKickoffInstruction(book, theme, words, characters) {
  // 有范本 → 手法一节应该从范本里【观察】出来，而不是模型凭空发明一套
  let refsHint = '';
  try {
    const dir = path.join(book.dir, 'style_refs');
    if (fs.readdirSync(dir).some(f => /\.(txt|md)$/i.test(f))) {
      refsHint = '【文风的唯一依据】本书 style_refs/ 目录里有作者选定的范本原文。'
        + '写【写作手法】这一节前先把它读一遍，手法一节要写的是【你从范本里观察到的做法】，'
        + '每条尽量带上范本里的例子；不要自己发明一套标准，也不要写"多用短句""注重细节"这类放之四海皆准的废话。';
    }
  } catch {}
  const chars = String(characters || '').replace(/[\r\n]+/g, '；').trim();
  const lo = book?.standards?.minChars || 3000;
  const hi = book?.standards?.targetCharsHi || 3600;
  const charLine = chars
    ? `【作者已指定角色，务必原样采用、不得改名或替换】：${chars}。主角写进「主角」那一节；作者点名的其他角色只在名册里登记一行，不要在 bible 里展开。`
    : '';
  const s = `你是资深网文主编。现在为《${book.title}》做【探索式立项——只定"怎么写"，不定"写什么"】。` +
    `题材/作者的想法：${theme || '（见题材说明）'}${words ? `；目标总字数：${words}` : ''}。` +
    charLine +
    `只做一件事：写出 novel_bible.md。这个文件【只允许有下面三节，多出任何一节都算违规】：` +
    `①【故事概述】——一段 150–250 字的散文式概述，说清主角是谁、身处什么处境、核心矛盾是什么、大致往哪个方向走；` +
    `不许写成阶段划分或路线图，不许分卷分章，不许写"第一阶段/中期/终局"，不许安排结局。` +
    `②【主角】——只写主角姓名 + 一到两行的身份/性格/初始处境。` +
    `不许列关键配角、反派、师门、组织、势力——配角等写到他那一章时【临时起名】，起了再登记名册。` +
    `③【写作手法】——这是本文件的主体，占八成篇幅，越具体越可执行越好：叙事人称与视角、叙事口吻与语感、` +
    `句式与段落形态（段落多长、换行密度、对话与叙述配比）、单章结构（开头怎么起、中段怎么推、章末钩子怎么抛）、` +
    `单章 ${lo}–${hi} 字、细节怎么给、对话怎么写（人物口吻如何区分）、爽点与节奏的做法、` +
    `命名口味基线（人名/地名什么味道——这条是给你以后【临时起配角名】时照着起的，务必写具体）。` +
    // 【删掉了】原来这里还要求写进"严禁逐句换行 / 实锚密度每 250–400 字一个 / 反 AI 味禁令
    // （禁段尾点题升华、禁句长均匀）"。那是开发者的纯文学审美，被这条指令【固化进书自己的
    // novel_bible.md】，此后每批都读到——改代码都救不回已经生成的书。
    // 文风该由 style_refs/ 的范本决定；bible 里的手法一节只该记这本书自己的观察。
    (refsHint ? refsHint : '') +
    `【硬性·绝不违反】bible 里不要写世界观设定长篇、力量/等级体系表、人物关系表、势力表、时间线、主题与禁区清单；` +
    `不要写任何剧情走向、阶段规划、卷数与章数规划、全书概略大纲；` +
    `【绝不在 outlines/ 下新建或写入任何文件】（有模板残留就留着别动）；绝不建"全书罗盘"；绝不写任何正文章节(.txt)。` +
    `再把 continuity_ledger.md 初始化成一张【人物名册】表（姓名｜身份｜当前处境｜首次出场章），现在只登记主角一行——` +
    `以后每临时起一个配角名，就往这张表追加一行，保证全书不改名、不串名。` +
    `完成后单独输出一行「【手法就绪：等作者给情节】」然后停下。全程遵守本目录 AGENTS.md 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 本卷共创·让 AI 拟【某一卷】的章级 beat 草案(喂上下文、返回文本供作者改，不落盘)。给 runModelOnce 用的 prompt。
// authorDirection：作者给的本卷走向（探索式必给；罗盘式可留空→依罗盘那一行）。给了就以它为准、AI 不得自行改主线方向。
export function buildVolumePlanPrompt(book, volNum, { bibleBrief = '', compass = '', prevEnding = '', cpv = 0, authorDirection = '' } = {}) {
  const n = parseInt(volNum, 10) || 1;
  const sug = suggestVolumesForWords(book?.standards?.totalWords, book?.standards?.volumes, cpv || book?.standards?.chaptersPerVolume);
  const effCpv = cpv > 0 ? cpv : (sug.chaptersPerVolume > 0 ? sug.chaptersPerVolume : 0);
  const approx = effCpv > 0 ? `约 ${effCpv} 章` : '20–40 章（据本卷体量自定）';
  const dir = String(authorDirection || '').trim();
  const basis = dir
    ? `依据：【作者给定的本卷走向（以此为准，不得擅自改主线方向，只把它拆成可执行的章级 beat）】 + 设定圣经 + 上一卷卷末局面。只拟这一卷，${approx}。`
    : (compass
        ? `依据：全书罗盘里第 ${n} 卷那一行的走向 + 设定圣经 + 上一卷卷末局面。只拟这一卷，${approx}。`
        : `本书未预设罗盘（探索式）。依据：设定圣经 + 上一卷卷末局面，给出【2–3 个不同的本卷走向选项】各一句话供作者挑，再按你认为最好的那个拟章级大纲。只拟这一卷，${approx}。`);
  return [
    `你是资深网文主编。为《${book.title}》拟【第 ${n} 卷】的分章大纲草案（章级 beat 表），供作者审改。`,
    basis,
    ``,
    dir ? `# 作者给定的本卷走向（最高优先，必须落实）\n${dir}\n` : '',
    `# 设定圣经（节选）`, bibleBrief || '（略）', ``,
    compass ? `# 全书罗盘（找到第 ${n} 卷那一行为准）\n${compass}\n` : '',
    prevEnding ? `# 上一卷卷末正文结尾（衔接用）\n${prevEnding}\n` : '',
    `# 输出要求（中文，只输出这一卷的章级大纲，别写正文、别写别的卷）`,
    `先给本卷【卷名】(4–6字) 与【本卷阶段目标：主角处境从什么→什么】一句话；`,
    `然后【逐章一行】：\`第N章 章名 | 核心事件/冲突 | 推进了什么 | 章末钩子\`；`,
    `节奏按规范：一个阶段目标用 3–8 章兑现、隔几章一次可感爽点、别把小事拉几十章、卷末留一个交给下一卷的钩子；`,
    `最后列【本卷伏笔布点表】：埋设章号→计划回收章号。`,
    `直接输出大纲正文，不要客套、不要代码块。`,
  ].filter(Boolean).join('\n');
}

// AI 上下文改名：把角色/地名/称呼在全书一致改，AI 先辨认"谁是谁/哪些同字无关"，只改该改的、绝不误伤、绝不写正文。单行。
export function buildRenameInstruction(book, from, to) {
  const f = String(from || '').replace(/[\r\n]+/g, ' ').trim();
  const t = String(to || '').replace(/[\r\n]+/g, ' ').trim();
  return (`作者要把本书里的【${f}】改名叫【${t}】。这是一次【上下文感知的全书改名】，务必干净、一致、不误伤：` +
    `第一步：通读 novel_bible.md 弄清【${f}】到底是谁——TA 的全名、单名/小名、以及别人对 TA 的各种称呼（如"某老师/老某/小某/姓某"这类），列个清单。` +
    `第二步：把【所有指向这个角色的叫法】在 novel_bible.md、outlines/、continuity_ledger.md、chapter_index.md 和 chapters/ 下【所有已写章节正文】里，一致改成对应的新叫法（全名→新全名、单名→新单名、"姓X老师"→"姓Y老师"…）。` +
    `第三步【绝不误伤】：与这个角色无关的同字一律不动——别的同姓角色、地名（如某某村）、以及系统/物件/专有名词里碰巧含这个字的。逐一甄别，宁可少改也不错改。` +
    `第四步：若这个名字本身牵动设定里的姓氏渊源或伏笔，在 bible 里把相关说明同步理顺，别留自相矛盾。` +
    `【硬性】只改上述文件，绝不新增或续写任何正文章节(.txt 不许多出一章)。改完在窗口用中文列出：TA 有哪几种叫法、各改了多少处、以及你【故意没动】的同字及原因。然后停下。全程遵守本目录 AGENTS.md 规范。`).replace(/[\r\n]+/g, ' ');
}

// 创作台：按作者【大白话】改设定/角色 或 某卷大纲，AI 只改对应文件、不写新正文。单行。
export function buildReviseSettingInstruction(book, { target, scope, instruction } = {}) {
  const ask = String(instruction || '').replace(/[\r\n]+/g, ' ').trim();
  if (target === 'outline') {
    const s = (scope || '当前卷').replace(/[\r\n]+/g, ' ').trim();
    return (`作者要调整【${s}】的大纲。请【只】打开并修改 outlines/ 下【${s}】对应的分章大纲（必要时同步 novel_bible.md 相关设定与 continuity_ledger.md），据作者要求改：「${ask}」。` +
      `改动落到具体章级 beat；与已写正文、主线伏笔保持一致，能不动已写章节就不动。【绝不写新正文章节(.txt)】。改完在窗口用一行中文简述你改了哪些文件、关键改了什么，然后停下。全程遵守本目录 AGENTS.md 规范。`).replace(/[\r\n]+/g, ' ');
  }
  return (`作者要调整本书的设定/角色。请【只】打开并修改 novel_bible.md（若牵涉后续走向，可同步相关 outlines/ 与 continuity_ledger.md），据作者要求改：「${ask}」。` +
    `保持与已写正文一致、不推翻已发生的剧情；改人物性格/动机时若影响后续，就在对应卷大纲里点到为止地调整。【绝不写新正文章节(.txt)】。改完在窗口用一行中文简述你改了哪些文件、关键改了什么，然后停下。全程遵守本目录 AGENTS.md 规范。`).replace(/[\r\n]+/g, ' ');
}

// 范围重写：把指定范围的章节【推倒重写】（不是润色）。单行。
// 列出本书 reviews/ 下的复检报告文件名（只列名，正文让 agent 自己去读——报告动辄上千行，塞进指令里没法要）。
export function reviewFilesOf(book) {
  try {
    return fs.readdirSync(path.join(book.dir, 'reviews'))
      .filter(f => /\.md$/i.test(f))
      .sort();
  } catch { return []; }
}

// useReviews：把「按复检报告重写」接上。
// 为什么需要：复检发现问题 → 写进 reviews/*.md → 但重写指令原来【完全不知道报告存在】，
// 只有一段自由文本「重点要求」，等于要作者把报告里那一条人肉复制粘贴过来。
// 而报告现在十一轮、一千两百多行，翻起来比重写还累。勾上这个就自动让 agent 先去报告里
// 检索与本范围相关的条目，把它们当成本次必须解决的清单。
// range 留空 = 【自动定范围】：哪几章有问题是报告说了算，不该反过来要作者先知道。
// 作者原话："必须指定章节，这个逻辑不对，不是自动重写。"
// maxChapters：一次最多重写多少章。整章重写是不可逆的大改，报告里攒了十几轮未决项，
// 不设上限它可能一口气动几十章——超出就先把清单摆出来让作者分批过目。
export function buildRewriteInstruction(book, range, note, { useReviews = false, maxChapters = 10 } = {}) {
  const auto = !String(range || '').trim() && useReviews;
  const r = auto ? '' : (range || '全书').trim();
  const focus = note ? `本次重写的重点要求：${String(note).replace(/[\r\n]+/g, ' ')}。` : '';
  const files = useReviews ? reviewFilesOf(book) : [];
  const reportList = files.length ? `本书 reviews/ 下有这些报告——${files.join('、')}。` : '';
  const caveat = '⚠️ 报告是历史记录，可能已经过期或记录过宽（此前多轮就纠正过好几处）：'
    + '报告与正文／novel_bible.md 冲突时【一律以正文与 bible 为准】，并在报告小节里说明哪一条对不上。';

  if (auto) {
    // 【自动定范围】先找出还没解决的问题章节 → 报清单 → 再逐章重写。
    const a = `对《${book.title}》做【按复检报告重写】——由你自己从报告里找出该重写哪些章，作者不指定范围。${reportList}`
      + `第一步【定范围】：通读 reviews/ 下的全部报告，把其中【仍未解决】的条目挑出来`
      + `（报告里已标注"已就地修正／已完成"的跳过；只留"隐患／未决项／需要整章重写／给了方案但没执行"这类），`
      + `再逐条核对正文确认问题【现在确实还在】——报告可能已经过期。`
      + `然后列出【真正需要整章重写的章节清单】，每章写明：章号、出自报告哪一条、为什么必须整章重写而不是就地改。`
      + `把这份清单写在你的第一条回复里。${caveat}`
      + `⚠️ 一次最多重写 ${maxChapters} 章：清单超过这个数就【只重写其中最该先动的 ${maxChapters} 章】，`
      + `其余在报告里列成"下一轮待办"，不要一口气全动——整章重写不可逆，作者需要分批过目。`
      + `若逐条核对下来【一章都不需要整章重写】（问题都能就地改、或早已解决），就【什么都不要改】，`
      + `直接在报告里写明结论并停下——不要为了有产出而制造重写。`
      + `第二步【重写】：把清单里每一章整章重写、覆盖原 .txt；动笔前先读 novel_bible.md、对应的 outlines 分章大纲，`
      + `以及该章【之后】已写的章节，确保新版与后文在人物、伏笔、设定、时间线上严丝合缝。`
      + `章号与卷目录结构保持不变（章名要调整则同步改 chapter_index.md）。${focus}`
      + `严禁改动清单之外的章节、不要新增后续章节。`
      + `第三步【交代】：逐章自检，更新 chapter_index.md 与 continuity_ledger.md，`
      + `并把"改了哪几章、各解决了报告里的哪一条、还剩哪些没动"追加写进 reviews/复检-全书.md。`
      + `全程严格遵守本目录 AGENTS.md 的 longform-webnovel-writer 规范，尤其【题材承诺兑现】【节奏与格局】【连续性】；`
      + `文风一律以 style_refs/ 的范本为准。`;
    return a.replace(/[\r\n]+/g, ' ');
  }

  const fromReviews = files.length
    ? `第0步【先读复检报告】：${reportList}`
      + `先在里面检索与【范围 ${r}】相关的条目（硬伤／隐患／未决项／建议／方案），逐条列成本次重写【必须解决的清单】，`
      + `写在你的第一条回复里；重写完成后逐条核对是否真的解决了，没解决的要说明为什么。${caveat}`
    : '';
  const s = `对《${book.title}》的【范围 ${r}】做【推倒重写】——不是润色、是从头写出更好的版本（旧版本已 git 存档、可回退）。` + fromReviews +
    `第一步：通读 novel_bible.md、该范围对应的 outlines 分章大纲，以及范围【之后】已写的章节，确保新版与后文在人物、伏笔、设定、时间线上严丝合缝。` +
    `第二步：把范围内每一章【整章重写】，覆盖原 .txt 文件；章号与卷目录结构保持不变（若大纲要求调整命名则同步改 chapter_index.md）。${focus}` +
    `第三步：逐章自检并更新 chapter_index.md。严禁改动范围之外的章节、不要新增后续章节。` +
    `全程严格遵守本目录 AGENTS.md 的 longform-webnovel-writer 规范，尤其【题材承诺兑现】【节奏与格局】【连续性】；文风一律以 style_refs/ 的范本为准。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 整本重立项：保留题材方向，重写 bible + 大纲 + 全部正文。单行。
export function buildReprojectInstruction(book, note) {
  const focus = note ? `调整重点：${String(note).replace(/[\r\n]+/g, ' ')}。` : '';
  const s = `对《${book.title}》做【整本推倒重立项】（旧的 bible / 大纲 / 正文已 git 存档、可回退）。保留题材大方向，但重做规划与正文：` +
    `第一步重写 novel_bible.md：一句话卖点、目标读者、时代世界观、力量/设定体系、主角与关键人物、对抗势力、主题、禁区、开篇策略、节奏与格局承诺、全书规模（卷数/每卷章数/总字数）。${focus}` +
    `第二步在 outlines/ 重排全卷分章大纲（每卷章级 beat 表 + 伏笔布点表，覆盖到全书结局）；为每一卷起一个有意境的卷名（4–6字副标题），大纲文件名带上卷名（卷xx<卷名>分章大纲.md），并把各卷卷名列进 bible 的“全书规模/卷名”（发布番茄按卷名建卷、卷必须有名）。` +
    `第三步从第 1 章开始重写正文，旧正文作废（可参考、不照搬），按 longform-webnovel-writer 规范与新大纲写，每批 ${book.standards?.batchSize || 3} 章自检；务必落实【开篇定位】（尽早立住主角身份+时代+核心爽点）与【题材承诺兑现】。` +
    `第四步重建 chapter_index.md，使其与新正文一致。全程遵守 AGENTS.md 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 收束令：进入收尾/完本冲刺阶段发给作者的指令。first=首次进入(给全套纪律)；否则给精简续推。单行。
export function buildFinaleInstruction(book, { first = false } = {}) {
  if (first) {
    const s = `现在进入《${book.title}》的【收尾 / 完本冲刺】阶段，从这一批起【只收不放】：` +
      `第一步通读 continuity_ledger.md 与各卷大纲，列出所有未回收伏笔、未了欠债与承诺、未交代的人物与线索、未兑现的开篇卖点；` +
      `第二步起【不要再引入任何新人物、新势力、新长线、新坑】；` +
      `第三步逐章加速向全书大高潮推进，把上面列出的未决项一个个在剧情里真正了结（确需舍弃的，在台账里标注"弃坑"并给一句合理交代，不许无视）；` +
      `第四步给主角与每个关键配角各自的结局或归宿（胜负、生死、聚散都要落地，不许人物凭空消失）；` +
      `第五步写出大高潮→结局，必要时加一段尾声收一收气口；保持既有文风与节奏，宁可多写两章把结局写满，也不要仓促烂尾。` +
      `当你确认主线冲突已解决、关键伏笔已回收、主要人物已有交代、结局已写完时，【不要再继续写】，在窗口单独输出一行「【完本待审】」然后停下，等待完本审稿。全程遵守 longform-webnovel-writer 规范。`;
    return s.replace(/[\r\n]+/g, ' ');
  }
  const s = `继续收尾：延续收束令，只收不放、不起新线，对照 continuity_ledger.md 把未回收伏笔与未了承诺继续逐条了结，` +
    `推进大高潮与结局并给人物收束。写够这一批后自检；当主线已解决、关键伏笔已回收、结局已写完时，输出一行「【完本待审】」停下等待完本审稿。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 完本审稿通过后，最后的收尾指令：写完结感言 + 标注全书完结。单行。
// 【这三件事是"完本"的硬标准，一件都不能是可选的】
// 原来第①条写的是「可选写一章简短的《完本感言》…或写一段简短尾声」——模型完全可以什么都不做，
// 而调用方发完这条指令就 stop 了，没人回头看。于是《大乾女帝贴身神探》标着已完本，
// 却一章尾声都没有、最后一章停在纯悬念上。
// 现在这三件事由 finaledone.mjs 逐项核对落盘结果，没做完不标完本，所以这里也必须说成硬要求。
export function buildAfterwordInstruction(book) {
  const s = `恭喜，《${book.title}》已通过完本审稿。现在做最后收尾，以下三件【都必须做完，不是可选】：` +
    `①写一章《完本感言 / 作者的话》或《尾声》（200–400字，真诚、不套路，谢读者、谈创作初衷与遗憾），` +
    `按正常章节命名规则落进 chapters/ 对应卷目录——必须是真的文件，不是只在对话里回复；` +
    `②在 chapter_index.md 末尾另起一行标注"全书完"（含总章数、约总字数）；` +
    `③在 novel_bible.md 顶部标注【已完结】。` +
    `三件做完后输出一行「【完本待审】」；系统会逐项核对文件，缺哪样会退回来让你补。`;
  return s.replace(/[\r\n]+/g, ' ');
}

// 构造"全卷大纲都搭好再开写"的立项指令。
// 必须是【单行】——多行 prompt 会被 agent 当作多行草稿、等待人工回车，无法自动开跑。
export function buildKickoffInstruction(book, theme, words, opts = {}) {
  const batch = book.standards?.batchSize || 3;
  // planOnly：网页版模型立项——只建 设定圣经 + 全卷大纲，不写正文（正文由网页版引擎另行续写）。
  if (opts.planOnly) {
    const p = `你是资深网文主编，现在为《${book.title}》做【立项规划】（只搭设定与大纲，绝不写正文）。` +
      `题材：${theme || '（见题材说明）'}；目标总字数：${words || '长篇，自定但需匹配卷数章数'}。` +
      `第一步立项：撰写 novel_bible.md（一句话卖点、目标读者、时代世界观、力量或设定体系、主角、关键配角、对抗势力、主题、禁区、命名风格基线）。` +
      `第二步全书规划（必须落实，不许留空）：据目标字数确定【总卷数、每卷约章数、单章目标字数】，并为每一卷写一句【格局承诺】，写入 bible 的“全书规模”与“节奏与格局承诺”。一个卷内单个阶段目标用 3–8 章兑现，严禁把小事拉成几十章。` +
      `第三步全书走向（迭代式·轻量，别铺满）：只在 novel_bible.md 写清【一句话全书走向】(主角从什么起点→中途大台阶→终局方向)、【总卷数】与每卷一句话的格局承诺、【全书主线爽点线】，并建一张【全书主线伏笔表】只列已确定的大伏笔(埋设→计划回收章号，可粗)。【不要】为后面每一卷预先铺卷级或章级细纲——后面的卷等写到时再展开(见第四步硬性闸门)，这样省资源、也让故事能随剧情自然生长、随时调整。` +
      `第四步只把【第 1 卷】细化到章级：为卷01 起一个有意境的卷名(4–6字)，建 outlines/卷01<卷名>分章大纲.md，逐章一行写清“该章核心事件/冲突、推进了什么、章末钩子”，并列出本卷伏笔布点表。【硬性闸门】：以后每开一个新卷，动笔前都必须先把该卷分章大纲细化到章级、并按当时剧情起好卷名，绝不在只有一句话走向时就开写。` +
      `第五步：建立并初始化 continuity_ledger.md。` +
      `第六步：完成上述全部规划后【立即停止，绝对不要写任何正文章节】——本书正文将由网页版模型另行续写。完成后单独输出一行「【立项完成：规划就绪，待网页版续写】」然后停下。` +
      `全程严格遵守本目录 AGENTS.md 的 longform-webnovel-writer 规范中关于设定与大纲的部分。`;
    return p.replace(/[\r\n]+/g, ' ');
  }
  const s = `你是资深网文主编与作者，现在为《${book.title}》立项并开写。` +
    `题材：${theme || '（见题材说明）'}；目标总字数：${words || '长篇，自定但需匹配卷数章数'}。` +
    `第一步立项：撰写 novel_bible.md（一句话卖点、目标读者、时代世界观、力量或设定体系——传统武侠国术宜用弱系统只记录或结算不替代修炼与道德抉择、主角、关键配角、对抗势力、主题、禁区、命名风格基线）。` +
    `第二步全书规划（必须落实，不许留空）：据目标字数确定【总卷数、每卷约章数、单章目标字数】，并为每一卷写一句【格局承诺】——本卷主角的处境(地点/权力层级/实力/对手量级)从什么状态升到什么状态；这些一并写入 bible 的“全书规模”与“节奏与格局承诺”。一个卷内的单个阶段目标原则上用 3–8 章兑现，严禁把一桩小事拉成几十章。` +
    `第三步全书走向（迭代式·轻量，别铺满）：只在 novel_bible.md 写清【一句话全书走向】(主角从什么起点→中途大台阶→终局方向)、【总卷数】与每卷一句话的格局承诺、【全书主线爽点线】；在 bible 或 outlines/主线伏笔表.md 建一张【全书主线伏笔表】，只列已确定的大伏笔(埋设→计划回收章号，可粗)。【不要】为后面每一卷预先铺卷级或章级细纲——采用迭代式规划：只把当前要写的这一卷细化，后面的卷等写到时再展开(见第四步硬性闸门)。这样省资源，也让故事能随剧情自然生长、随时调整方向。` +
    `第四步只把【第 1 卷】细化到章级：为卷01 起一个有意境的卷名(4–6字副标题)、建 outlines/卷01<卷名>分章大纲.md，逐章一行写清"该章核心事件/冲突、推进了什么(人物/关系/线索)、章末钩子"，并列出本卷【伏笔布点表】(埋设→回收章号)。【硬性闸门】：以后任何一卷在动笔前，其分章大纲都必须先细化到章级 beat（并按当时剧情起好卷名），绝不在只有一句话走向时就开写。` +
    `第五步：建立并初始化 continuity_ledger.md。` +
    `第六步【大纲待审】：完成上述全部规划后，先【不要写正文】。在窗口单独输出一行哨兵「【大纲待审：立项】」然后停下等待——系统会自动调一位主编审你的 bible 与大纲。收到主编审稿意见（reviews/大纲审稿-立项.md）后，按意见修订 bible 与大纲。` +
    `第七步开写：修订完成后开始写第 1 批 ${batch} 章正文，写入 chapters/卷01/，仅正文不写标题，每章严格对齐该章 beat 与章末钩子，写完做常规批次自检。` +
    `全程严格遵守本目录 AGENTS.md 的 longform-webnovel-writer 规范。`;
  return s.replace(/[\r\n]+/g, ' ');
}
