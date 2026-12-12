// 模型 CLI 支持：codex / claude / gemini / qwen / qoder / trae / agy 的检测、启动命令、初始指令注入方式
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const MODELS = {
  codex: {
    id: 'codex',
    name: 'Codex (OpenAI)',
    bin: 'codex',
    untermAgentId: 'codex-cli',
    // codex 接受首个位置参数作为初始指令。Windows 下其内置沙箱常 "spawn setup refresh" 失败，
    // 导致无法读写文件 → 默认加 --dangerously-bypass-approvals-and-sandbox（书目录是独立 git 仓库，
    // 由 autopilot 驱动，可接受）。可用 config.codexBypassSandbox=false 关闭。
    seedArgs: (instruction, cfg) => {
      const args = [];
      if (!cfg || cfg.codexBypassSandbox !== false) args.push('--dangerously-bypass-approvals-and-sandbox');
      args.push(instruction);
      return args;
    },
    note: '原生支持 ~/.codex/skills 的 longform-webnovel-writer；本书目录另有 AGENTS.md 双保险。',
  },
  claude: {
    id: 'claude',
    name: 'Claude Code',
    bin: 'claude',
    untermAgentId: 'claude-code',
    // 默认加 --dangerously-skip-permissions：这一条把【认审批弹窗】整类问题从根上去掉。
    //
    // 为什么值得（2026-09-05 血泪）：claude 一次 TUI 改版就同时打断四处——审批框加了边框、
    // 改文件的问句从 "Do you want to proceed?" 换成 "Do you want to make this edit to X?"、
    // 信任目录框重写成无编号且默认高亮 "No, exit"、退出后弹窗残影留在滚动历史里。
    // 每一处都要靠截屏猜它长什么样，它每改一次界面我们就断一次。不弹窗就没有这一整类问题。
    //
    // 安全边界：书目录是【独立 git 仓库】，开窗前还会 gitSnapshot 存档；agent 全程由 autopilot 驱动、
    // 只干写作那点事。而且【本来也没有真正的把关】——autopilot 的职责就是无条件替作者点同意，
    // 加这个开关只是把"每次都点一遍"变成"一次都不用点"，并没有放宽实际权限。
    // codex 早就是这么干的（codexBypassSandbox，见上）。要关就设 config.claudeSkipPermissions=false。
    //
    // ⚠️ 首次在一个目录用这个开关，claude 会弹一次 bypass 警告框，且【默认高亮是 "1. No, exit"】——
    // 闭眼回车就是把 agent 关掉。autopilot 的 optionChoice() 已经能识别并改选肯定项（有回归测试）。
    seedArgs: (instruction, cfg) => {
      const args = [];
      if (!cfg || cfg.claudeSkipPermissions !== false) args.push('--dangerously-skip-permissions');
      args.push(instruction);
      return args;
    },
    note: '读取本书目录 CLAUDE.md 作为写作规范。默认带 --dangerously-skip-permissions（不弹审批框，'
      + 'autopilot 不必靠认屏幕来点同意）；要恢复弹窗设 claudeSkipPermissions=false。',
  },
  agy: {
    id: 'agy',
    name: 'Antigravity / agy（Google）',
    bin: 'agy',
    untermAgentId: 'agy',
    // 实测 agy 1.1.27 的接口与 claude 几乎一致：
    //   -i / --prompt-interactive  带初始指令进交互（编排走这条）
    //   -p / --print               一次性喂 prompt（立项/简介那类元任务走这条）
    //   --dangerously-skip-permissions  自动批准所有工具权限请求
    // 默认加免审批开关，理由与 claude 那条完全相同（见下方 claude.seedArgs 的长注释）：
    // autopilot 的职责本来就是无条件替作者点同意，不弹窗只是把"每次都点"变成"一次都不用点"，
    // 并没有放宽实际权限；而"认弹窗"是这套编排里最脆的一环，能绕开就绕开。
    // 要恢复弹窗设 config.agySkipPermissions=false。
    seedArgs: (instruction, cfg) => {
      try { ensureAgySettings(); } catch {}
      const args = [];
      if (!cfg || cfg.agySkipPermissions !== false) args.push('--dangerously-skip-permissions');
      if (cfg?.agyModel) args.push('--model', normalizeAgyModelId(cfg.agyModel));
      if (cfg?.agyEffort) args.push('--effort', String(cfg.agyEffort));
      args.push('-i', instruction);
      return args;
    },
    // ⚠️ agy 装完默认可能不在 PATH 里（或通过 WinGet 安装在 Packages 目录），由 detectModel 的兜底路径自动探测。
    note: 'Google Antigravity 的 CLI（支持交互窗口与无头省钱模式）。读本书目录 AGENTS.md 作为写作规范。'
      + '装完若提示"不在 PATH"，跑一次 `agy install` 配置环境变量，或让程序按默认/WinGet 安装路径自动找。',
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    bin: 'gemini',
    untermAgentId: 'gemini-cli',
    // gemini 用 -i 进入交互并带初始 prompt
    seedArgs: (instruction, _cfg) => ['-i', instruction],
    note: '读取本书目录 GEMINI.md / AGENTS.md 作为写作规范。',
  },
  qwen: {
    id: 'qwen',
    name: '通义 Qwen Code',
    bin: 'qwen',
    untermAgentId: 'qwen-code',
    // qwen-code 是 gemini-cli 分支，同样用 -i 进交互并带初始 prompt
    seedArgs: (instruction, _cfg) => ['-i', instruction],
    note: '阿里通义 Qwen Code（gemini-cli 分支）。首次跑 `qwen` 选 Qwen OAuth 登录即得每日免费额度（约 2000 次/日）。'
      + '读本书目录 QWEN.md / GEMINI.md / AGENTS.md 作为写作规范。',
  },
  qoder: {
    id: 'qoder',
    name: 'Qoder CLI（阿里）',
    bin: 'qoder',
    // 命令名因渠道而异：国际版装出 qoder / qodercli（npm 包 @qoder-ai/qodercli）；
    // 国内版（qoder.cn 安装脚本，npm 包 @qodercn-ai/qoderclicn）装出 qodercn / qoderclicn。全都认。
    altBins: ['qodercli', 'qodercn', 'qoderclicn'],
    untermAgentId: 'qoder',
    // 实测 Qoder CLI（2026-12 文档）：
    //   -i / --prompt-interactive "<指令>"   先执行初始指令，再进交互（编排走这条，与 gemini/qwen 的 -i 同形）
    //   -p / --print                         非交互，prompt 可走 argv 或 stdin
    //   --yolo / --dangerously-skip-permissions  等价于 --permission-mode bypass_permissions
    // 默认加免审批开关，理由与 claude 那条完全相同（见 claude.seedArgs 的长注释）：
    // autopilot 的职责本来就是无条件替作者点同意，不弹窗只是把"每次都点"变成"一次都不用点"。
    // 要恢复弹窗设 config.qoderSkipPermissions=false。
    seedArgs: (instruction, cfg) => {
      const args = [];
      if (!cfg || cfg.qoderSkipPermissions !== false) args.push('--dangerously-skip-permissions');
      args.push('-i', instruction);
      return args;
    },
    note: '读取本书目录 AGENTS.md 作为写作规范。交互带初始指令走 -i，无头走 -p。'
      + '首次运行 qoder / qodercn 后在交互界面输入 /login 登录'
      + '（或设 QODER_PERSONAL_ACCESS_TOKEN；国内版是 QODERCN_PERSONAL_ACCESS_TOKEN）。'
      + '国内版用 qoder.cn 安装脚本（命令 qodercn），国际版用 qoder.com（命令 qoder / qodercli）。'
      + '默认带 --dangerously-skip-permissions（不弹审批框）；要恢复弹窗设 qoderSkipPermissions=false。'
      + 'Windows arm64 暂不支持。',
  },
  trae: {
    id: 'trae',
    name: 'Trae（字节跳动）',
    bin: 'trae-cli',
    untermAgentId: 'trae-cli',
    // 字节开源 Trae Agent：单任务用 `trae-cli run "<task>"`（非交互、执行完即退出）。
    // 默认走 run，把整批写作指令一次性交给它执行；想用对话式可设 config.traeInteractive=true
    // 改走 `trae-cli interactive`（进 REPL 后由 autopilot 注入续写指令驱动下一批）。
    seedArgs: (instruction, cfg) =>
      cfg && cfg.traeInteractive ? ['interactive'] : ['run', instruction],
    note: '字节开源 Agent CLI（Claude Code/Gemini CLI 的国产平替）。读本书目录 AGENTS.md 作为写作规范。'
      + '需先装 trae-cli（pip install trae-agent / 见官方仓库）并配好 trae_config.json 或模型 API Key。'
      + '默认 run 模式写完一批即退出；要 autopilot 连续续写可设 traeInteractive=true。',
  },
  // —— 网页版写作模型（kind:'web'）——
  // 不跑本地 CLI，而是驱动 通义千问/ChatGPT/Claude 的网页聊天框写小说（白嫖各家免费额度）。
  // 由 webwriter.mjs 把上下文包送进聊天框、抓正文、自己解析落盘（模型只吐文字、不写文件）。
  // 「可用性」不靠 where 命令——detectModel 里对 kind:'web' 直接返回 available:true，
  // 真正的可用性取决于运行时是否配了已登录该站点的 Unzoo profile（在写作端校验）。
  'web-qwen': {
    id: 'web-qwen',
    name: '通义千问 网页版',
    kind: 'web',
    adapterId: 'qwen',
    note: '驱动 qianwen.com（千问）网页版写作，白嫖免费额度。需先在 Unzoo 里用一个已登录通义千问的账号（profilePath）。选择器已对真实登录页校准。',
  },
  'web-doubao': {
    id: 'web-doubao',
    name: '豆包 网页版',
    kind: 'web',
    adapterId: 'doubao',
    note: '驱动 doubao.com 网页版写作，白嫖免费额度。需先在 Unzoo 里用一个已登录豆包的账号（profilePath）。回答抓取以哨兵兜底、选择器无关，较稳。',
  },
  'web-chatgpt': {
    id: 'web-chatgpt',
    name: 'ChatGPT 网页版',
    kind: 'web',
    adapterId: 'chatgpt',
    note: '驱动 chatgpt.com 网页版写作。需先在 Unzoo 里用一个已登录 ChatGPT 的账号（profilePath），选择器待对真实页面校准。',
  },
  'web-claude': {
    id: 'web-claude',
    name: 'Claude 网页版',
    kind: 'web',
    adapterId: 'claude',
    note: '驱动 claude.ai 网页版写作。需先在 Unzoo 里用一个已登录 Claude 的账号（profilePath），选择器待对真实页面校准。',
  },
  'web-grok': {
    id: 'web-grok',
    name: 'Grok 网页版',
    kind: 'web',
    adapterId: 'grok',
    note: '驱动 grok.com 网页版写作（xAI 没有本地 CLI，只能走网页）。需先在 Unzoo 里用一个【已登录 Grok 且有正常浏览历史】的账号——干净 profile 直连 grok.com 会被 Cloudflare 判为机器人并拦截。选择器待对真实页面校准。',
  },
  // —— API 写作模型（kind:'api'）——
  // 直连中文大模型的 OpenAI 兼容接口写小说（apiwriter.mjs）：稳、能写文件、连续跑，不碰浏览器。
  // 「可用性」= 是否配了该家 API Key（detectModel 里对 kind:'api' 直接返回 available:true，真正校验在写作端/设置里）。
  // 给「国内、用不了 Claude、要省钱」的场景：智谱 glm-4-flash 免费；DeepSeek 极便宜；通义 API 有免费额度。
  'api-zhipu': {
    id: 'api-zhipu',
    name: '智谱 GLM（API·免费）',
    kind: 'api',
    provider: 'zhipu',
    note: '智谱 GLM API（open.bigmodel.cn）。推荐 glm-4.5-flash（免费且强，能写连贯长章）；glm-4-flash 会复读凑字勿用。在「设置 · API 模型」填 API Key 即用。',
  },
  'api-deepseek': {
    id: 'api-deepseek',
    name: 'DeepSeek（API·便宜）',
    kind: 'api',
    provider: 'deepseek',
    note: 'DeepSeek API（platform.deepseek.com）。写作强、价格极低。在「设置 · API 模型」填 API Key 即用。',
  },
  'api-dashscope': {
    id: 'api-dashscope',
    name: '通义千问（API·免费额度）',
    kind: 'api',
    provider: 'dashscope',
    note: '通义 DashScope API（阿里云）。qwen-plus/qwen-max，有免费额度。在「设置 · API 模型」填 API Key 即用。',
  },
  'api-bailian': {
    id: 'api-bailian',
    name: '百炼订阅（多家旗舰·订阅制）',
    kind: 'api',
    provider: 'bailian',
    note: '阿里云百炼 Token Plan / Coding Plan：一个 sk-sp- 开头的 key 拿到多家旗舰模型'
      + '（qwen3.8-max / qwen3.7-plus / glm-5.2 / deepseek-v4-pro …），订阅制不按 token 计费。'
      + '实测写中文网文 deepseek-v4-pro 文笔最好。⚠️ 端点与模型名都跟按量付费的通义 API 不同，别混填。',
  },
  'api-doubao': {
    id: 'api-doubao',
    name: '豆包（API·中文语感最对路）',
    kind: 'api',
    provider: 'doubao',
    note: '字节火山方舟。最懂中文语境、口语和网络梗，写网文的"网感"是几家里最对路的。'
      + '⚠️ 模型名要填【推理接入点 ID】(ep-xxxx)，不是模型名——在方舟控制台「在线推理」里建。',
  },
  'api-moonshot': {
    id: 'api-moonshot',
    name: 'Kimi（API·长文本/润色）',
    kind: 'api',
    provider: 'moonshot',
    note: '月之暗面。长文本处理强，适合当【挑刺/润色】那一轮，而不是打初稿。platform.moonshot.cn 拿 Key。',
  },
  'api-ernie': {
    id: 'api-ernie',
    name: '文心一言（API·中式表达）',
    kind: 'api',
    provider: 'ernie',
    note: '百度千帆。中式表达自然，对文言、网络梗理解到位。console.bce.baidu.com/qianfan 拿 Key。',
  },
  // —— 本地模型（kind:'api' + provider:'local'）——
  // 走同一条 OpenAI 兼容通道，只是指向 127.0.0.1 上自己跑的 Ollama / LM Studio / llama.cpp。
  // 不要 key、不要额度、不要联网，写多少章都不花钱，稿子也不出本机。
  // 代价是速度：12G 卡跑 14B 出一章 3000 字约 2–4 分钟（云端 20–40 秒），适合挂着长跑。
  'api-local': {
    id: 'api-local',
    name: '本地模型（Ollama·免费·离线）',
    kind: 'api',
    provider: 'local',
    note: '跑在本机，零成本零额度、断网可写、内容不出本机。中文网文选 Qwen 系（qwen3:14b 是 12G 显存的甜点档）；'
      + 'Gemma 中文有明显翻译腔、且不能出图，不建议用来写网文。先 `ollama pull qwen3:14b`，'
      + '再在「设置 · 本地模型」确认地址与模型名。跑 `novel local` 可按你的显卡出建议并体检。',
  },
};

export function getModel(id) {
  return MODELS[id] || MODELS[String(id || '').toLowerCase()];
}

// 检测某个 CLI 是否可用（在 PATH 中能解析到）
// 各家 CLI 装完但没进 PATH 时的默认安装位置。只在 where/which 找不到时才查。
function fallbackBins(id) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const local = process.env.LOCALAPPDATA || (home && path.join(home, 'AppData', 'Local')) || '';
  const wingetAgy = [];
  if (local) {
    wingetAgy.push(path.join(local, 'Microsoft', 'WinGet', 'Links', 'agy.exe'));
    const pkgDir = path.join(local, 'Microsoft', 'WinGet', 'Packages');
    try {
      for (const d of fs.readdirSync(pkgDir)) {
        if (/^Google\.AntigravityCLI/i.test(d)) wingetAgy.push(path.join(pkgDir, d, 'agy.exe'));
      }
    } catch {}
  }
  const map = {
    // 实测：agy 可能装在 %LOCALAPPDATA%\agy\bin\agy.exe、WinGet Packages 目录、/opt/homebrew/bin/agy 或 ~/.gemini/antigravity-cli/bin
    agy: [
      local && path.join(local, 'agy', 'bin', 'agy.exe'),
      ...wingetAgy,
      home && path.join(home, '.gemini', 'antigravity-cli', 'bin', 'agy.exe'),
      home && path.join(home, '.agy', 'bin', 'agy'),
      '/opt/homebrew/bin/agy',
      '/usr/local/bin/agy',
      home && path.join(home, '.local', 'bin', 'agy'),
      home && path.join(home, '.npm-global', 'bin', 'agy'),
    ],
    claude: [
      home && path.join(home, '.local', 'bin', 'claude.exe'),
      home && path.join(home, '.local', 'bin', 'claude'),
      home && path.join(home, '.npm-global', 'bin', 'claude'),
      '/opt/homebrew/bin/claude',
      '/usr/local/bin/claude',
    ],
    codex: [
      home && path.join(home, '.npm-global', 'bin', 'codex'),
      home && path.join(home, '.local', 'bin', 'codex'),
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
    ],
    gemini: [
      home && path.join(home, '.npm-global', 'bin', 'gemini'),
      home && path.join(home, '.local', 'bin', 'gemini'),
      '/opt/homebrew/bin/gemini',
      '/usr/local/bin/gemini',
    ],
    qwen: [
      home && path.join(home, '.npm-global', 'bin', 'qwen'),
      home && path.join(home, '.local', 'bin', 'qwen'),
      '/opt/homebrew/bin/qwen',
      '/usr/local/bin/qwen',
    ],
    // Qoder CLI：官方安装脚本默认落 ~/.local/bin（国际版 qoder / qodercli，国内版 qodercn / qoderclicn），
    // npm 方式落在 npm 全局 bin，配置目录分别在 ~/.qoder 与 ~/.qoder-cn。
    qoder: [
      home && path.join(home, '.local', 'bin', 'qoder'),
      home && path.join(home, '.local', 'bin', 'qodercli'),
      home && path.join(home, '.local', 'bin', 'qodercn'),
      home && path.join(home, '.local', 'bin', 'qoderclicn'),
      home && path.join(home, '.npm-global', 'bin', 'qoder'),
      home && path.join(home, '.npm-global', 'bin', 'qodercli'),
      home && path.join(home, '.npm-global', 'bin', 'qodercn'),
      home && path.join(home, '.qoder', 'bin', 'qoder'),
      home && path.join(home, '.qoder-cn', 'bin', 'qodercn'),
      '/opt/homebrew/bin/qoder',
      '/usr/local/bin/qoder',
      local && path.join(local, 'qoder', 'bin', 'qoder.exe'),
      local && path.join(local, 'Programs', 'qoder', 'qoder.exe'),
      local && path.join(local, 'Programs', 'qoder-cn', 'qodercn.exe'),
      local && path.join(local, 'qoder-cn', 'bin', 'qodercn.exe'),
    ],
  };
  return (map[id] || []).filter(Boolean);
}

// 真正拿去 spawn 的可执行文件：PATH 里有就用命令名（便携），没有就用检测到的绝对路径。
// 血泪：agy 装在 %LOCALAPPDATA% gy in 且【不进 PATH】，detectModel 靠兜底路径认出来了，
// 但 runModelOnce / launch.ps1 仍然照 m.bin='agy' 去跑 → "'agy' 不是内部或外部命令"，
// 而那句报错还会被当成"模型的回答"洗进简介里。界面上显示"可用"、一跑就废，最难查。
export function resolveBin(id) {
  const d = detectModel(id);
  if (!d || !d.available) return getModel(id)?.bin || id;
  // 只有【靠兜底路径找到】的才用绝对路径。where/which 能找到的一律仍用命令名——
  // npm 装的 shim（codex/gemini/qwen）在 Windows 上是无扩展名文件，靠 PATHEXT 才解析到 .cmd，
  // 直接拿 where 报的那个无扩展名路径去 spawn 反而跑不起来。
  // d.bin 是实际探测到的命令名：qoder 装成 qodercli 时要以 qodercli 去跑。
  return d.viaFallback && d.path ? d.path : (d.bin || getModel(id)?.bin || id);
}

export function detectModel(id) {
  const m = getModel(id);
  if (!m) return { id, available: false, reason: '未知模型' };
  // 网页版模型：不靠 PATH 里的 CLI，可用性取决于运行时的 Unzoo profile（写作端校验）。
  // 这里直接判为 available，避免 where/which 把它误判为不可用。
  if (m.kind === 'web') {
    return { id: m.id, name: m.name, kind: 'web', adapterId: m.adapterId, bin: null, available: true, path: '', note: m.note };
  }
  // API 模型：可用性取决于是否配了该家 API Key（真正校验在写作端/设置里）。这里直接判 available，避免误判不可用。
  if (m.kind === 'api') {
    return { id: m.id, name: m.name, kind: 'api', provider: m.provider, bin: null, available: true, path: '', note: m.note };
  }
  const isWin = process.platform === 'win32';
  const probeOne = (name) => isWin
    ? spawnSync('where', [name], { encoding: 'utf8' })
    : spawnSync('which', [name], { encoding: 'utf8' });
  // 主命令名找不到时，再试 altBins（如 qodercli）。记下实际命中的命令名，spawn 时用它。
  let path = '';
  let binName = m.bin;
  let available = false;
  for (const name of [m.bin, ...(m.altBins || [])]) {
    const probe = probeOne(name);
    const p = (probe.stdout || '').trim().split(/\r?\n/)[0] || '';
    if (probe.status === 0 && p) { path = p; binName = name; available = true; break; }
  }
  // 【PATH 之外的兜底】有些 CLI 装完默认不改 PATH（agy 就是：装在
  // %LOCALAPPDATA%\agy\bin\agy.exe，要另跑一次 `agy install` 才进 PATH）。
  // 只靠 where/which 会把"装了但没配 PATH"报成"不可用"——用户明明装了却在界面上选不到，
  // 完全看不出为什么。所以再按各家的默认安装位置找一遍。
  let viaFallback = false;
  if (!available) {
    for (const p of fallbackBins(m.id)) {
      try { if (fs.existsSync(p)) { path = p; available = true; viaFallback = true; break; } } catch {}
    }
  }
  return { id: m.id, name: m.name, bin: binName, available, path, viaFallback, note: m.note, untermAgentId: m.untermAgentId };
}

export function detectAll() {
  return Object.keys(MODELS).map(detectModel);
}

// agy 交互界面把 settings.json 里的 model 存成 Display Name（如 "Gemini 4 Argon (Medium)"），
// 但 agy 1.5+ 的 -p / -i 启动执行器时只认模型 slug（如 "gemini-4-argon-medium"），
// 直接读 Display Name 会报错：failed to construct executor: plan model not specified; you must specify a valid model。
const AGY_MODEL_MAP = {
  'gemini 4 carbon (medium)': 'gemini-4-carbon-medium',
  'gemini 4 carbon (high)': 'gemini-4-carbon-high',
  'gemini 4 carbon (low)': 'gemini-4-carbon-low',
  'gemini 4 argon (medium)': 'gemini-4-argon-medium',
  'gemini 4 argon (high)': 'gemini-4-argon-high',
  'gemini 4 argon (low)': 'gemini-4-argon-low',
  'gemini 4 hydrogen (high)': 'gemini-4-hydrogen-high',
  'gemini 4 hydrogen (xhigh)': 'gemini-4-hydrogen-xhigh',
  'gemini 4 hydrogen (medium)': 'gemini-4-hydrogen-medium',
  'gemini 4 hydrogen (low)': 'gemini-4-hydrogen-low',
  'orchestrator (carbon)': 'gemini-pro-orchestrator',
  'orchestrator (argon)': 'gemini-pro-orchestrator-argon',
  'gemini 3.8 flash (high)': 'gemini-3.8-flash-high',
  'gemini 3.8 flash (medium)': 'gemini-3.8-flash-medium',
  'gemini 3.8 flash (low)': 'gemini-3.8-flash-low',
  'claude opus 5.5 (low)': 'claude-opus-5-5-low',
  'claude opus 5.5 (medium)': 'claude-opus-5-5-medium',
  'claude opus 5.5 (high)': 'claude-opus-5-5-high',
  'claude sonnet 5.5 (low)': 'claude-sonnet-5-5-low',
  'claude sonnet 5.5 (medium)': 'claude-sonnet-5-5-medium',
  'claude sonnet 5.5 (high)': 'claude-sonnet-5-5-high',
  'gpt-oss 120b (medium)': 'gpt-oss-120b-medium',
};

export function normalizeAgyModelId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  const low = s.toLowerCase();
  if (AGY_MODEL_MAP[low]) return AGY_MODEL_MAP[low];
  if (/^[a-z0-9._-]+$/.test(s)) return s;
  return low
    .replace(/[()]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/^claude-(opus|sonnet)-(\d+)\.(\d+)/, 'claude-$1-$2-$3');
}

// 确保 ~/.gemini/antigravity-cli/settings.json 里的 model 是合法 slug，并可选将 dir 加入 trustedWorkspaces
export function ensureAgySettings(dir) {
  const home = process.env.USERPROFILE || process.env.HOME || '';
  if (!home) return false;
  const f = path.join(home, '.gemini', 'antigravity-cli', 'settings.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(f, 'utf8')) || {}; } catch {}
  let dirty = false;
  let addedWorkspace = false;

  if (cfg.model && typeof cfg.model === 'string') {
    const norm = normalizeAgyModelId(cfg.model);
    if (norm && norm !== cfg.model) {
      cfg.model = norm;
      dirty = true;
    }
  } else if (!cfg.model && !dir) {
    cfg.model = 'gemini-4-argon-medium';
    dirty = true;
  }

  if (dir) {
    const list = Array.isArray(cfg.trustedWorkspaces) ? cfg.trustedWorkspaces : [];
    const want = path.resolve(dir);
    if (!list.some(x => path.resolve(String(x)) === want)) {
      cfg.trustedWorkspaces = [...list, want];
      dirty = true;
      addedWorkspace = true;
    }
  }

  if (dirty) {
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, JSON.stringify(cfg, null, 2), 'utf8');
    } catch {}
  }
  return addedWorkspace;
}

// 把一个目录写进 agy 的 trustedWorkspaces，免得窗口起来先弹一个"是否信任此项目"。
// 同时顺手修正 settings.json 中被交互式 TUI 写成 Display Name 的 model 字段。
export function trustAgyWorkspace(dir) {
  if (!dir) return false;
  return ensureAgySettings(dir);
}

// 这个模型能不能【无头跑】（一次性 spawn、没有窗口、没人能点同意）。
// 演进：早期 agy 1.1.27 的 -p 凭据不落盘且 Windows 下非 TTY 丢 stdout，当时只能排除 agy；
// 自 agy 1.3.x 起，print 模式已支持静默复用登录态（Print mode: silent auth succeeded）、
// 继承 settings.json 策略，并修复了 Windows 管道输出与 stdin 阻塞问题，实测可稳定无头运行。
export function canRunHeadless(modelId) {
  const m = getModel(modelId);
  if (!m) return false;
  if (m.kind === 'web' || m.kind === 'api') return false;   // 这两类本来就不走 spawn
  return !!m.bin;
}

const CLI_INSTALL_HINTS = {
  claude: {
    installCmd: 'npm install -g @anthropic-ai/claude-code',
    loginArgs: ['auth', 'login'],
    loginCmd: 'claude auth login',
    needsProxy: true,
    note: '运行后按提示按回车打开浏览器授权 Anthropic 账号，或配置 ANTHROPIC_API_KEY。',
  },
  agy: {
    installCmd: 'winget install Google.Antigravity',
    loginArgs: [],
    loginCmd: 'agy',
    needsProxy: true,
    note: '若已安装但不在 PATH，可在终端运行 agy install；首次运行 agy 会弹出 Google OAuth 授权。',
  },
  codex: {
    installCmd: 'npm install -g @openai/codex',
    loginArgs: ['login'],
    loginCmd: 'codex login',
    needsProxy: true,
    note: '运行 codex login 用 ChatGPT 账号登录，或配置 OPENAI_API_KEY。',
  },
  gemini: {
    installCmd: 'npm install -g @google/gemini-cli',
    loginArgs: [],
    loginCmd: 'gemini',
    needsProxy: true,
    note: '首次运行 gemini 选择 Google 登录，或配置 GEMINI_API_KEY。',
  },
  qwen: {
    installCmd: 'npm install -g @qwen-code/qwen-code',
    loginArgs: [],
    loginCmd: 'qwen',
    needsProxy: false,
    note: '首次运行 qwen 选择 Qwen OAuth 登录，即可领取每日免费额度。',
  },
  qoder: {
    // 国内版（Qoder CN）安装脚本装出 qodercn；国际版装出 qoder / qodercli。
    // 上方按钮会直接在内置终端执行 installCmd，因此按当前平台给出可执行的命令。
    installCmd: process.platform === 'win32'
      ? 'irm https://qoder.cn/install.ps1 | iex'
      : 'curl -fsSL https://qoder.cn/install | bash',
    loginArgs: [],
    loginCmd: 'qoder',
    needsProxy: false,
    note: '上方为国内版 Qoder CN 官方安装脚本（装出 qodercn 命令，npm 备用：npm install -g @qodercn-ai/qoderclicn）。'
      + '国际版：curl -fsSL https://qoder.com/install | bash（装出 qodercli），'
      + '或 npm install -g @qoder-ai/qodercli。'
      + '首次运行后在交互界面输入 /login 完成登录；也可设 PAT：国内版 QODERCN_PERSONAL_ACCESS_TOKEN，国际版 QODER_PERSONAL_ACCESS_TOKEN。'
      + '注意 Windows arm64 暂不支持。',
  },
  trae: {
    installCmd: '请从 Trae 官网安装 Trae CLI',
    loginArgs: [],
    loginCmd: 'trae-cli',
    needsProxy: false,
    note: '首次运行 trae-cli 完成登录。',
  },
};

function nonEmptyFile(p, minBytes = 20) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size >= minBytes;
  } catch { return false; }
}

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/**
 * 检测 CLI 模型的登录状态与安装/登录引导信息。
 * web / api 模型不走本地 CLI，返回 supported: false。
 */
export function detectModelAuth(id, detected = null, { checkCli = false } = {}) {
  const m = getModel(id);
  if (!m || m.kind === 'web' || m.kind === 'api') {
    return { supported: false, loggedIn: true, status: 'n/a' };
  }
  const det = detected || detectModel(id);
  const hint = CLI_INSTALL_HINTS[id] || {
    installCmd: '', loginArgs: [], loginCmd: m.bin, needsProxy: false, note: '',
  };
  if (!det.available) {
    return {
      supported: true,
      installed: false,
      loggedIn: false,
      status: 'not_installed',
      method: null,
      detail: '未检测到 CLI 可执行文件',
      ...hint,
    };
  }

  const home = process.env.USERPROFILE || process.env.HOME || '';
  let loggedIn = false;
  let method = null;
  let detail = '';

  if (id === 'claude') {
    if (process.env.ANTHROPIC_API_KEY) {
      loggedIn = true; method = 'api_key'; detail = '已配置 ANTHROPIC_API_KEY';
    } else if (checkCli) {
      const r = spawnSync(det.path || m.bin, ['auth', 'status'], {
        encoding: 'utf8', timeout: 4000, windowsHide: true,
      });
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      const j = (() => { try { return JSON.parse(r.stdout || '{}'); } catch { return null; } })();
      if (j && typeof j.loggedIn === 'boolean') {
        loggedIn = j.loggedIn;
        method = j.authMethod || (loggedIn ? 'oauth' : null);
        detail = loggedIn ? `已登录 (${method || 'oauth'})` : 'Claude Code 尚未登录';
      }
    }
    if (!loggedIn && !detail && home) {
      const cred = readJsonSafe(path.join(home, '.claude', '.credentials.json'));
      const hasOauth = !!(cred?.claudeAiOauth?.accessToken || cred?.claudeAiOauth?.refreshToken || cred?.oauthAccount);
      const claudeJson = readJsonSafe(path.join(home, '.claude.json'));
      const hasAcct = !!(claudeJson?.oauthAccount?.emailAddress || claudeJson?.oauthAccount?.accountUuid);
      if (hasOauth || hasAcct) {
        loggedIn = true; method = 'oauth'; detail = claudeJson?.oauthAccount?.emailAddress || '已登录';
      } else {
        detail = '未检测到 Claude 登录凭据';
      }
    }
  } else if (id === 'agy') {
    if (home) {
      const stateA = path.join(home, '.gemini', 'antigravity', 'antigravity_state.pbtxt');
      const stateB = path.join(home, '.gemini', 'antigravity-cli', 'jetski_state.pbtxt');
      const googleAcc = readJsonSafe(path.join(home, '.gemini', 'google_accounts.json'));
      if (nonEmptyFile(stateA, 30) || nonEmptyFile(stateB, 30) || googleAcc?.active) {
        loggedIn = true;
        method = 'google_oauth';
        detail = googleAcc?.active ? `已登录 (${googleAcc.active})` : '已检测到 Antigravity 登录态';
      } else {
        detail = '未检测到 Antigravity 登录态';
      }
    }
  } else if (id === 'codex') {
    if (process.env.OPENAI_API_KEY) {
      loggedIn = true; method = 'api_key'; detail = '已配置 OPENAI_API_KEY';
    } else if (home) {
      const auth = readJsonSafe(path.join(home, '.codex', 'auth.json'));
      if (auth?.tokens?.access_token || auth?.tokens?.refresh_token || auth?.OPENAI_API_KEY) {
        loggedIn = true; method = auth?.OPENAI_API_KEY ? 'api_key' : 'chatgpt_oauth'; detail = '已检测到 Codex 登录凭据';
      } else {
        detail = '未检测到 Codex 登录凭据';
      }
    }
  } else if (id === 'gemini') {
    if (process.env.GEMINI_API_KEY) {
      loggedIn = true; method = 'api_key'; detail = '已配置 GEMINI_API_KEY';
    } else if (home) {
      const creds = readJsonSafe(path.join(home, '.gemini', 'oauth_creds.json'));
      const acc = readJsonSafe(path.join(home, '.gemini', 'google_accounts.json'));
      if (creds?.refresh_token || creds?.access_token || acc?.active) {
        loggedIn = true; method = 'google_oauth'; detail = acc?.active ? `已登录 (${acc.active})` : '已检测到 Gemini 登录态';
      } else {
        detail = '未检测到 Gemini 登录凭据';
      }
    }
  } else if (id === 'qwen') {
    if (process.env.DASHSCOPE_API_KEY || process.env.OPENAI_API_KEY) {
      loggedIn = true; method = 'api_key'; detail = '已配置 API Key';
    } else if (home) {
      const creds = readJsonSafe(path.join(home, '.qwen', 'oauth_creds.json'));
      if (creds?.refresh_token || creds?.access_token) {
        loggedIn = true; method = 'qwen_oauth'; detail = '已检测到 Qwen 登录态';
      } else {
        detail = '未检测到 Qwen 登录凭据';
      }
    }
  } else if (id === 'qoder') {
    // 双渠道：国际版配置目录 ~/.qoder，国内版 ~/.qoder-cn（QODERCN_CONFIG_DIR 可改）。
    // 浏览器登录（/login）后凭据落盘在 <配置目录>/.auth/user；PAT 也各认各的环境变量。
    const cnPat = process.env.QODERCN_PERSONAL_ACCESS_TOKEN;
    const intlPat = process.env.QODER_PERSONAL_ACCESS_TOKEN;
    if (cnPat || intlPat) {
      loggedIn = true; method = 'pat';
      detail = cnPat ? '已配置 QODERCN_PERSONAL_ACCESS_TOKEN' : '已配置 QODER_PERSONAL_ACCESS_TOKEN';
    } else if (home) {
      const cnDir = process.env.QODERCN_CONFIG_DIR || path.join(home, '.qoder-cn');
      const intlDir = path.join(home, '.qoder');
      if (nonEmptyFile(path.join(cnDir, '.auth', 'user'), 20)) {
        loggedIn = true; method = 'oauth'; detail = '已登录（Qoder CN）';
      } else if (nonEmptyFile(path.join(intlDir, '.auth', 'user'), 20)) {
        loggedIn = true; method = 'oauth'; detail = '已登录（Qoder）';
      } else {
        detail = '未检测到 Qoder 登录态';
      }
    }
  } else {
    loggedIn = true; method = 'unknown'; detail = '已安装';
  }

  return {
    supported: true,
    installed: true,
    loggedIn,
    status: loggedIn ? 'logged_in' : 'not_logged_in',
    method,
    detail: detail || (loggedIn ? '已登录' : '未登录'),
    ...hint,
  };
}

export function detectAllWithAuth(opts = {}) {
  return detectAll().map((m) => ({ ...m, auth: detectModelAuth(m.id, m, opts) }));
}
