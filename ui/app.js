// StoryAlter 桌面端 GUI 前端逻辑（原 Novel Studio）（零依赖）。served by Node 引擎 / 或 Tauri 加载。
// Tauri v2(Win) 用 http://tauri.localhost 提供资源 → 此时引擎在另一个源(127.0.0.1:8799)；
// 浏览器直连引擎时则用同源。
const IS_TAURI = location.hostname === 'tauri.localhost' || location.protocol === 'tauri:' || (typeof window !== 'undefined' && !!window.__TAURI__);
const API = (!IS_TAURI && (location.protocol === 'http:' || location.protocol === 'https:'))
  ? location.origin : 'http://127.0.0.1:8799';

// 调 Tauri 原生命令（桌面应用内可用）。v2: window.__TAURI__.core.invoke；v1: window.__TAURI__.invoke。
const HAS_TAURI = typeof window !== 'undefined' && !!window.__TAURI__;
async function tauriInvoke(cmd, args) {
  const t = window.__TAURI__;
  if (!t) throw new Error('not-tauri');
  const inv = (t.core && t.core.invoke) || t.invoke;
  if (!inv) throw new Error('invoke 不可用');
  return inv(cmd, args);
}

const $ = (s) => document.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
const fmtTok = (n) => !n ? '0' : n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : '' + n;
const fmtCost = (n) => (!n || n <= 0) ? '¥0' : n < 0.01 ? '<¥0.01' : n < 1 ? '¥' + n.toFixed(3).replace(/0$/, '') : '¥' + n.toFixed(2);

async function api(p, method = 'GET', body) {
  const opt = { method, headers: { 'Content-Type': 'application/json' } };
  if (body) opt.body = JSON.stringify(body);
  const r = await fetch(API + p, opt);
  const t = await r.text();
  let j; try { j = t ? JSON.parse(t) : {}; } catch { j = { error: t }; }
  if (!r.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j;
}

let STATE = { models: [], books: [], sessions: [], config: {}, env: null };
let STOP_DRAINING = false;   // 优雅停止中（按钮已变"立即停止"）
let CUR = null;       // 当前打开的书
let STREAM = null;    // 当前 SSE
const PUBLISHING = new Set();   // 正在发布的书 slug（客户端状态；关弹窗后仍可从书卡回到进度）

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), 2600);
}

// ---------- 统一任务条（顶栏常驻）----------
// 病根：三个「停止」各管各的（btnStop 写作 / rbStop 待拍板 / pbStop 发布）。长任务跑起来，
// 作者得先认出是哪个在跑才知道点哪个。这里做一个【当前任务状态中心】：谁起长任务谁登记
// （在跑什么 kind / 标题 / 进度 / 怎么停），任务条上只有一个停止，按 kind 委托回各自的停法。
// 旧的三个按钮【保留不删】，只是改成委托到同一套停止逻辑，免得漏接别处的调用。
//
// 任务条 DOM 由 index.html 提供：容器 .taskbar/#taskBar（空闲加 .idle），
// 里面 .tb-what（在跑什么）/.tb-progress（进度）/.tb-stop（停止）。
// DOM 可能还没到位 → 所有取用都做存在性判断，拿不到就静默跳过，绝不抛异常。
const TASK = { kind: null, label: '', progress: '', pct: null, onStop: null, busy: false, meta: null };
let WRITING = false;   // 写作 autopilot 是否在跑（收掉短任务时要据此把条还给「写作中」）

function taskEls() {
  if (typeof document === 'undefined') return null;
  const bar = document.getElementById('taskBar') || document.querySelector('.taskbar');
  if (!bar) return null;
  return {
    bar,
    what: bar.querySelector('.tb-what'),
    progress: bar.querySelector('.tb-progress'),
    stop: bar.querySelector('.tb-stop'),
  };
}

function taskRender() {
  const e = taskEls(); if (!e) return;
  const on = !!TASK.kind;
  e.bar.classList.toggle('idle', !on);
  if (on && TASK.kind) e.bar.dataset.taskKind = TASK.kind; else delete e.bar.dataset.taskKind;
  // 进度条宽度交给 CSS：拿 --tb-pct 画即可（没有百分比时是 0%）
  try { e.bar.style.setProperty('--tb-pct', (TASK.pct == null ? 0 : TASK.pct) + '%'); } catch {}
  if (e.what) e.what.textContent = on ? (TASK.label || '任务进行中') : '空闲';
  if (e.progress) {
    const pct = TASK.pct == null ? '' : Math.round(TASK.pct) + '%';
    e.progress.textContent = on ? [pct, TASK.progress].filter(Boolean).join(' · ') : '';
  }
  if (e.stop) {
    e.stop.disabled = !on || TASK.busy || !TASK.onStop;
    e.stop.onclick = taskStopClick;   // 幂等：DOM 后到也能补上
  }
}

function taskStart(opt) {
  const o = opt || {};
  TASK.kind = o.kind || 'task';
  TASK.label = o.label || '任务进行中';
  TASK.progress = o.text || '';
  TASK.pct = (o.pct == null || !Number.isFinite(Number(o.pct))) ? null : Number(o.pct);
  TASK.onStop = typeof o.onStop === 'function' ? o.onStop : null;
  TASK.busy = false;
  TASK.meta = o.meta == null ? null : o.meta;   // 谁起的任务（如发布的书 slug），收条时好对上
  taskRender();
}

function taskProgress(opt) {
  if (!TASK.kind) return;
  const o = opt || {};
  if (o.text != null) TASK.progress = String(o.text).replace(/\s+/g, ' ').slice(0, 80);
  if (o.pct != null && Number.isFinite(Number(o.pct))) TASK.pct = Math.max(0, Math.min(100, Number(o.pct)));
  if (o.label != null) TASK.label = String(o.label);
  taskRender();
}

// taskEnd() 收当前任务；taskEnd('write') 只收指定 kind——
// 免得一个先结束的任务把后起的那个从条上抹掉。
function taskEnd(kind) {
  if (kind && TASK.kind && TASK.kind !== kind) return;
  const was = TASK.kind;
  TASK.kind = null; TASK.label = ''; TASK.progress = ''; TASK.pct = null; TASK.onStop = null; TASK.busy = false; TASK.meta = null;
  // 写作还在跑、条却被发布/导入/拍板这些短任务临时占着：收掉它之后把条还给「写作中」，
  // 否则一次发布结束会把仍在跑的写作从条上抹掉，作者又找不到停止了。
  if (was && was !== 'write' && WRITING) { taskStartWrite(); return; }
  taskRender();
}

async function taskStopClick() {
  if (!TASK.kind || TASK.busy) return;
  const fn = TASK.onStop;
  if (!fn) return;
  TASK.busy = true; TASK.progress = '停止中…'; taskRender();
  try { await fn(); }
  catch (e) { toast('停止失败：' + ((e && e.message) || e)); }
  finally { TASK.busy = false; taskRender(); }
}

// 旧的三个停止按钮走这里：在跑的正是自己这档任务就走统一逻辑（带 busy 锁和"停止中"提示），
// 否则退回直接调各自的停法（别处可能在任务条登记之外触发）。
function taskStopVia(kind, fallback) {
  if (TASK.kind === kind && TASK.onStop) return taskStopClick();
  // 退路：这档任务没登记在条上（别处直接起的）→ 直接调各自的停法。
  // 各自的停法都会自己报错，这里只吞掉 promise，别留未处理拒绝。
  try { return Promise.resolve(fallback()).catch(() => {}); } catch { return undefined; }
}

// ---------- 弹窗结果区：跑完不关窗 ----------
// index.html 每个弹窗里有一个 <div class="modal-result" id="<前缀>Result">（默认隐藏，加 .show 才显示）。
// 跑完把结果写进去、弹窗留着，作者能对着结果决定下一步；容器不在就返回 false，调用处退回原行为。
function modalResultEl(prefix) {
  if (!prefix || typeof document === 'undefined') return null;
  return document.getElementById(prefix + 'Result');
}
function showModalResult(prefix, html, opts) {
  const box = modalResultEl(prefix); if (!box) return false;
  const o = opts || {};
  if (o.append) box.insertAdjacentHTML('beforeend', html == null ? '' : String(html));
  else box.innerHTML = html == null ? '' : String(html);
  box.classList.add('show'); box.classList.remove('hidden');
  if (o.scroll) box.scrollTop = box.scrollHeight;
  return true;
}
// 纯文本结果（预览清单 / 进度日志都是带换行的纯文本）：塞进一个 <pre> 里，保留换行。
function showModalResultText(prefix, text) {
  return showModalResult(prefix, '<pre class="mr-pre">' + esc(text) + '</pre>');
}
function appendModalResultText(prefix, text) {
  const box = modalResultEl(prefix); if (!box) return false;
  let pre = box.querySelector('pre.mr-pre');
  if (!pre) { pre = document.createElement('pre'); pre.className = 'mr-pre'; box.appendChild(pre); }
  pre.textContent += text;
  box.classList.add('show'); box.classList.remove('hidden');
  box.scrollTop = box.scrollHeight;
  return true;
}
function clearModalResult(prefix) {
  const box = modalResultEl(prefix); if (!box) return false;
  box.innerHTML = ''; box.classList.remove('show'); box.classList.add('hidden');
  return true;
}

// ---------- 导航 ----------
document.querySelectorAll('.nav-item').forEach(b => b.addEventListener('click', () => showView(b.dataset.view)));
function showView(name) {
  document.querySelectorAll('.nav-item').forEach(n => n.classList.toggle('active', n.dataset.view === name));
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  const map = { shelf: 'view-shelf', corpus: 'view-corpus', usage: 'view-usage', settings: 'view-settings', env: 'view-env', video: 'view-video' };
  $('#' + (map[name] || 'view-shelf')).classList.remove('hidden');
  document.body.classList.toggle('in-reader', name === 'read');
  if (name === 'corpus') renderCorpusView();
  if (name === 'usage') renderUsage();
  if (name === 'settings') renderSettings();
  if (name === 'env') renderEnv();
  if (name === 'shelf') closeStream();
}

// ---------- 全局深浅外观切换 ----------
function applyAppTheme(t = localStorage.getItem('ns_app_theme') || 'dark') {
  document.body.dataset.appTheme = t;
  const btn = $('#btnAppTheme');
  if (btn) btn.textContent = t === 'light' ? '🌙 切换深色外观' : '☀️ 切换浅色外观';
}
applyAppTheme();
$('#btnAppTheme')?.addEventListener('click', () => {
  const next = document.body.dataset.appTheme === 'light' ? 'dark' : 'light';
  localStorage.setItem('ns_app_theme', next);
  applyAppTheme(next);
});

// ---------- 启动 ----------
async function boot() {
  try {
    const b = await api('/api/bootstrap');
    STATE = { ...STATE, ...b };
    try { STATE.styles = await api('/api/styles'); } catch { STATE.styles = []; }
    $('#engineDot').classList.add('ok'); $('#engineText').textContent = '引擎已连接';
    renderShelf(); fillModels(); fillStyles();
  } catch (e) {
    $('#engineDot').classList.add('bad'); $('#engineText').textContent = '引擎未连接';
    setTimeout(boot, 1500);
  }
}
async function refresh() { try { const b = await api('/api/bootstrap'); STATE = { ...STATE, ...b }; renderShelf(); } catch {} }

function fillModels() {
  const opts = STATE.models.map(m => `<option value="${m.id}" ${m.available ? '' : 'disabled'}>${esc(m.name)}${m.available ? '' : '（未装）'}</option>`).join('');
  $('#nbModel').innerHTML = opts; $('#writeModel').innerHTML = opts;
  const imp = $('#nbImpModel'); if (imp) imp.innerHTML = opts;
}
function fillStyles() {
  const sel = $('#nbStyle'); if (!sel) return;
  const presets = (STATE.styles || []).map(s => `<option value="${s.id}">${esc(s.name)}（${esc(s.short)}）</option>`).join('');
  sel.innerHTML = `<option value="auto">🤖 AI 据题材自动选（推荐）</option>` + presets;
}

// ---------- 书架 ----------
let SHELF_FILTER = 'all';
let SHELF_QUERY = '';

function renderShelfHero(books, running) {
  const hero = $('#shelfHero');
  if (!hero) return;
  const totalBooks = books.length;
  let totalChaps = 0;
  let totalKb = 0;
  let doneBooks = 0;
  for (const b of books) {
    totalChaps += (b.stats?.chapters || 0);
    totalKb += (b.stats?.kb || 0);
    if (b.status === '已完本') doneBooks++;
  }
  const totalWan = ((totalKb * 1024) / 3 / 10000).toFixed(1);
  hero.innerHTML = `
    <div class="sh-stats">
      <div class="sh-stat"><b>${totalBooks}</b><span>部作品</span></div>
      <div class="sh-stat"><b>${totalChaps.toLocaleString()}</b><span>累计已写章数</span></div>
      <div class="sh-stat"><b>${totalWan} 万</b><span>累计创作总字数</span></div>
      <div class="sh-stat"><b>${running.size}</b><span>正在写作会话</span></div>
    </div>
    <div class="sh-controls">
      <input type="search" class="sh-search" id="shSearchInput" placeholder="🔍 搜索书名 / 题材…" value="${esc(SHELF_QUERY)}" />
      <div class="sh-tabs">
        <button type="button" class="sh-tab ${SHELF_FILTER === 'all' ? 'active' : ''}" data-sh-filter="all">全部 (${totalBooks})</button>
        <button type="button" class="sh-tab ${SHELF_FILTER === 'serial' ? 'active' : ''}" data-sh-filter="serial">连载中 (${totalBooks - doneBooks})</button>
        <button type="button" class="sh-tab ${SHELF_FILTER === 'done' ? 'active' : ''}" data-sh-filter="done">已完本 (${doneBooks})</button>
      </div>
    </div>`;
  hero.querySelectorAll('[data-sh-filter]').forEach(btn => {
    btn.addEventListener('click', () => { SHELF_FILTER = btn.dataset.shFilter; renderShelf(); });
  });
  const sIn = $('#shSearchInput');
  if (sIn) {
    sIn.addEventListener('input', () => {
      SHELF_QUERY = sIn.value;
      const q = SHELF_QUERY.trim().toLowerCase();
      document.querySelectorAll('#shelf .book-card:not(.new)').forEach(card => {
        const match = !q || card.textContent.toLowerCase().includes(q);
        card.classList.toggle('hidden', !match);
      });
    });
  }
}

function renderShelf() {
  const shelf = $('#shelf'); shelf.innerHTML = '';
  const running = new Set(STATE.sessions.filter(s => s.running !== false).map(s => s.slug));
  renderShelfHero(STATE.books || [], running);
  const filtered = (STATE.books || []).filter(b => {
    if (SHELF_FILTER === 'done' && b.status !== '已完本') return false;
    if (SHELF_FILTER === 'serial' && b.status === '已完本') return false;
    if (SHELF_QUERY.trim()) {
      const q = SHELF_QUERY.trim().toLowerCase();
      const hay = ((b.title || '') + ' ' + (b.genre || '')).toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
  for (const b of filtered) {
    const card = el('div', 'book-card');
    const coverImg = b.stats?.cover
      ? `<img class="card-cover" src="${API}/api/book/cover?book=${encodeURIComponent(b.slug)}&t=${b.stats.coverMtime || 0}" alt="封面">`
      : `<div class="card-cover none">暂无<br>封面</div>`;
    const ch = b.stats?.chapters || 0;
    const wan = ((b.stats?.kb || 0) * 1024) / 3 / 10000;
    const targetCh = Number(b.targetChapters) || (Number(b.volumes || 0) * Number(b.chaptersPerVolume || 0)) || 0;
    const pct = targetCh > 0 ? Math.min(100, Math.round((ch / targetCh) * 100)) : (ch > 0 ? Math.min(100, Math.round((ch / 500) * 100)) : 0);
    const progress = ch ? `已写 ${ch}${targetCh ? '/' + targetCh : ''} 章 · ${wan >= 0.1 ? wan.toFixed(1) + ' 万字' : Math.round(wan * 10000) + ' 字'}` : '尚未开写';
    card.innerHTML = `
      ${running.has(b.slug) ? '<div class="running-tag"><span class="dot live"></span>写作中</div>' : ''}
      <button class="card-del" data-act="del" title="删除这本书">✕</button>
      <div class="card-top">
        ${coverImg}
        <div class="card-info">
          <h3>${esc(b.title)}</h3>
          <div class="genre">${esc(b.genre || '未设题材标签')}</div>
          <div class="card-prog-wrap">
            <div class="card-progress">${esc(progress)}</div>
            <div class="card-prog-bar"><i style="width:${pct}%"></i></div>
          </div>
        </div>
      </div>
      <div class="meta">
        <span class="pill model">${esc(modelName(b.model))}</span>
        ${b.status === '已完本' ? '<span class="pill done">✅ 已完本</span>' : b.status === '收尾中' ? '<span class="pill finale">🏁 收尾中</span>' : b.status === '已放弃' ? '<span class="pill warn">🚫 已放弃</span>' : '<span class="pill">连载中</span>'}
        ${b.fanqie?.status ? `<span class="pill ${b.fanqie.status === '已完结' ? 'done' : (b.status === '已完本' && b.fanqie.status !== '已完结' ? 'warn' : '')}" title="番茄平台状态">番茄·${esc(b.fanqie.status)}</span>` : ''}
        ${PUBLISHING.has(b.slug) ? '<span class="pill publishing" data-act="pubbadge" title="正在发布到番茄，点我看进度">📤 发布中</span>' : ''}
        <span class="pill cadence hidden" data-act="cadence" title="番茄满 7 天没有新章上线就暂停推荐"></span>
        <span class="pill issues hidden" data-act="issues" title="点开看这本书要处理什么"></span>
      </div>
      <div class="card-actions">
        <button class="card-btn primary" data-act="write">✍️ 创作台</button>
        <button class="card-btn" data-act="read" title="沉浸阅读已写章节">📖 阅读</button>
        <button class="card-btn" data-act="publish" title="发布章节到番茄">📤 发布</button>
        <button class="card-btn icon" data-act="nameexp" title="多书名与多封面实验">🧪</button>
      </div>`;
    card.querySelector('[data-act="write"]').addEventListener('click', (e) => { e.stopPropagation(); openWrite(b); });
    card.querySelector('[data-act="read"]').addEventListener('click', (e) => { e.stopPropagation(); openReader(b); });
    card.querySelector('[data-act="publish"]').addEventListener('click', (e) => { e.stopPropagation(); CUR = b; openPublish(b); });
    card.querySelector('[data-act="nameexp"]').addEventListener('click', (e) => { e.stopPropagation(); openNameExp(b); });
    card.querySelector('[data-act="del"]').addEventListener('click', (e) => { e.stopPropagation(); openDelete(b); });
    card.querySelector('[data-act="issues"]').addEventListener('click', (e) => { e.stopPropagation(); openWrite(b); });
    card.querySelector('[data-act="cadence"]').addEventListener('click', (e) => { e.stopPropagation(); CUR = b; openPublish(b); });
    const pubBadge = card.querySelector('[data-act="pubbadge"]');
    if (pubBadge) pubBadge.addEventListener('click', (e) => { e.stopPropagation(); CUR = b; openPublish(b); });
    card.addEventListener('click', () => openWrite(b));
    card.dataset.slug = b.slug;
    shelf.appendChild(card);
  }
  const add = el('div', 'book-card new', '＋ 新建作品');
  add.addEventListener('click', openModal);
  shelf.appendChild(add);
  renderCompanionBanner();
  paintShelfStatus();
}

let _companionBannerDismissed = false;
function renderCompanionBanner() {
  const box = $('#companionBanner');
  if (!box) return;
  const comp = STATE.companions;
  if (!comp || _companionBannerDismissed) { box.classList.add('hidden'); return; }
  const ut = comp.unterm || {};
  const uz = comp.unzoo || {};
  const needUntermGui = !ut.guiInstalled;
  const needUnzooInstall = !uz.installed;
  const needUnzooLaunch = uz.installed && !uz.running;
  if (!needUntermGui && !needUnzooInstall && !needUnzooLaunch) {
    box.classList.add('hidden');
    return;
  }
  const items = [];
  if (needUntermGui) {
    items.push(`
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:8px 12px;background:rgba(52,214,166,0.07);border:1px solid rgba(52,214,166,0.22);border-radius:8px;">
        <div style="font-size:12.5px;line-height:1.5;">
          <b style="color:#34D6A6;">⚡ Unterm Core 无头终端引擎已内置集成</b>
          <span style="opacity:.85;"> — 无需额外安装即可直接用 CLI 模型立项与后台写作。如需查看实时终端画面或手动接管窗口，可下载可视化客户端：</span>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <a class="btn tiny primary" href="${esc(ut.downloadUrl || 'https://github.com/zhitongblog/unterm/releases/latest')}" target="_blank" rel="noopener" style="text-decoration:none;">⬇️ 下载 Unterm 客户端</a>
        </div>
      </div>
    `);
  }
  if (needUnzooInstall) {
    items.push(`
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:8px 12px;background:rgba(251,191,36,0.08);border:1px solid rgba(251,191,36,0.28);border-radius:8px;">
        <div style="font-size:12.5px;line-height:1.5;">
          <b style="color:#fbbf24;">🌐 未检测到 Unzoo AI 浏览器</b>
          <span style="opacity:.85;"> — 番茄自动发布、全账号流量留存诊断、多书名实验、拆书对标及免费网页版模型需配合 Unzoo 浏览器使用：</span>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <a class="btn tiny primary" href="${esc(uz.downloadUrl || 'https://unzoo.ai/download')}" target="_blank" rel="noopener" style="text-decoration:none;">⬇️ 下载 Unzoo 浏览器</a>
          <a class="btn tiny ghost" href="${esc(uz.githubUrl || 'https://github.com/zhitongblog/unzooai-skills/releases')}" target="_blank" rel="noopener" style="text-decoration:none;">GitHub Releases</a>
        </div>
      </div>
    `);
  } else if (needUnzooLaunch) {
    items.push(`
      <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;padding:8px 12px;background:rgba(96,165,250,0.08);border:1px solid rgba(96,165,250,0.25);border-radius:8px;">
        <div style="font-size:12.5px;line-height:1.5;">
          <b style="color:#60a5fa;">🌐 Unzoo 浏览器未运行</b>
          <span style="opacity:.85;"> — 检测到本机已安装 Unzoo，启动后即可使用番茄自动发布、流量分析与多书名实验：</span>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button class="btn tiny primary" id="btnBannerLaunchUnzoo">🚀 一键启动 Unzoo 浏览器</button>
        </div>
      </div>
    `);
  }
  box.className = '';
  box.innerHTML = `
    <div style="display:flex;flex-direction:column;gap:8px;position:relative;padding-right:28px;">
      ${items.join('')}
      <button id="btnDismissCompanion" title="本次隐藏提示" style="position:absolute;right:4px;top:6px;background:transparent;border:none;color:var(--muted);cursor:pointer;font-size:14px;padding:4px;">✕</button>
    </div>
  `;
  $('#btnDismissCompanion')?.addEventListener('click', () => {
    _companionBannerDismissed = true;
    box.classList.add('hidden');
  });
  $('#btnBannerLaunchUnzoo')?.addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    btn.disabled = true; btn.textContent = '⏳ 正在启动…';
    try {
      await api('/api/companion/launch', 'POST', { target: 'unzoo' });
      toast('已启动 Unzoo 浏览器，等待服务端口就绪…');
      setTimeout(refresh, 3000);
    } catch (e) {
      toast('启动失败：' + e.message);
      btn.disabled = false; btn.textContent = '🚀 一键启动 Unzoo 浏览器';
    }
  });
}

// 把「在等你做什么」和异常计数补到已经画好的卡片上。
// 分两步加载是故意的：封面和书名一出来人就能动手，这一步 10 本书约 360ms，
// 塞进 bootstrap 会让整个开屏都等它。失败就【保持原样】，不要把卡片改成错的。
async function paintShelfStatus() {
  let rows;
  try { rows = (await api('/api/shelf-status')).books || []; } catch { return; }
  for (const r of rows) {
    const card = document.querySelector(`.book-card[data-slug="${CSS.escape(r.slug)}"]`);
    if (!card) continue;
    const btn = card.querySelector('[data-act="write"]');
    // 主按钮说的是【这本书现在该干什么】，不是一律"写作"
    if (btn && r.nextLabel) btn.textContent = ({ write: '✍️ ', watch: '👀 ', review: '⏸ ', outline: '🧭 ', finale: '🏁 ', publish: '📤 ' }[r.next] || '') + r.nextLabel;
    // 断更格：番茄满 7 天读者读不到新章就停推荐，而停推荐是在读人数的第一杀手
    //（2026-09-26 实测：139 章的吕布 669 人，499 章 167 万字的圣女 1 人，差别只在断没断过）。
    // 所以它不跟「N 件要处理」挤在一起——那一格是个计数，这一格要把天数说出来。
    const cdPill = card.querySelector('[data-act="cadence"]');
    if (cdPill) {
      const cd = r.cadence;
      if (cd) {
        cdPill.textContent =
          cd.level === 'dead' ? `🛑 断更 ${cd.days} 天`
          : cd.level === 'thin' ? (cd.stock ? `📉 库存 ${cd.stock} 章` : '📉 库存见底')
          : `⚠️ ${cd.days} 天没更`;
        cdPill.title = cd.text;
        cdPill.classList.toggle('bad', cd.level === 'dead' || cd.level === 'danger');
        cdPill.classList.remove('hidden');
      } else {
        cdPill.classList.add('hidden');
      }
    }
    const bad = r.bad || 0, warn = r.warn || 0;
    const pill = card.querySelector('[data-act="issues"]');
    if (!pill) continue;
    if (bad + warn > 0) {
      pill.textContent = bad ? `🔴 ${bad} 件要处理` : `🟡 ${warn} 件要知道`;
      pill.classList.toggle('bad', bad > 0);
      pill.classList.remove('hidden');
    } else {
      pill.classList.add('hidden');
    }
  }
}
function modelName(id) { return (STATE.models.find(m => m.id === id) || {}).name || id; }

// ---------- 写作工作台 ----------
// 详情页页头的封面缩略图。带 mtime 做 cache-buster，否则换完封面还显示旧图。
// 点它直接开封面管理——没封面时点占位块也能进去做一个。
function renderHeadCover(book) {
  const img = $('#writeCover'), none = $('#writeCoverNone');
  if (!img || !none) return;
  const has = !!book?.stats?.cover;
  if (has) {
    img.src = `${API}/api/book/cover?book=${encodeURIComponent(book.slug)}&t=${book.stats.coverMtime || 0}`;
    img.classList.remove('hidden'); none.classList.add('hidden');
  } else {
    img.classList.add('hidden'); none.classList.remove('hidden');
  }
}
$('#writeCover')?.addEventListener('click', () => openCover());
$('#writeCoverNone')?.addEventListener('click', () => openCover());

function openWrite(book) {
  CUR = book; showWriteView();
  document.body.classList.remove('in-reader');
  $('#writeTitle').textContent = '《' + book.title + '》';
  renderHeadCover(book);
  $('#writeModel').value = book.model || STATE.config.defaultModel;
  syncWebProfileUI();   // 若默认/上次是网页版模型 → 显示并填充网页账号选择器
  // 探索式(freehand)没有大纲：不能让 AI 自己"续写下一批"——没有作者的情节就该停下等
  $('#writeTask').value = book.planMode === 'freehand'
    ? `请阅读 AGENTS.md 与 novel_bible.md 的【写作手法】。本书是探索式、没有任何大纲，剧情只能由我一段段给：请把我在这里给的情节自拆 3–5 章写完就停；如果我没给新情节，就回一句「等作者给情节」并停下，不要自行推进剧情。`
    : `请阅读 AGENTS.md 写作规范与 novel_bible.md，续写下一批 ${book.standards?.batchSize || 3} 章，写完自检。`;
  $('#mirror').textContent = '（开始写作后，这里实时显示 AI 写作过程）';
  $('#logFeed').innerHTML = '';
  $('#wbTarget').value = book.targetChapters || 0;
  loadOral(book.slug);   // 口语密度闸：当前设置 + 按前文的建议值
  $('#writeMode').value = book.participation || (book.writeMode === 'review' ? 'chapter' : 'volume');
  // 探索式(freehand)：全书不建任何大纲 → 藏掉「🧭 本卷大纲」，改用共创面板逐段给情节
  if ($('#btnVolPlan')) $('#btnVolPlan').classList.toggle('hidden', book.planMode === 'freehand');
  setSynopsisBox(book);
  const running = STATE.sessions.find(s => s.slug === book.slug && s.running !== false);
  setWriting(!!running);
  $('#writeTokens').textContent = 'tokens ' + fmtTok(book.tokens || 0);
  hideReviewBar(); showReviewBar();   // 若有待确认审稿，恢复动作条
  renderBoard(book.slug);   // 创作看板：我在哪 / 健康体检 / 下一步
  ovhPoll();                // 改造流水线在跑就把进度卡亮出来（没跑过就不显示）
  if (running) openStream(book.slug);
}
// 「此刻」卡：一本书的处境 + 该处理的异常 + 一个主行动。
//
// 替代原来的「创作看板」。原看板只给数字（523章 / 4245KB / tokens），不给结论——
// 而结论所需要的材料软件全都有，只是没人把它们摆出来：
//   · 后端 /api/book/dashboard 【早就算出了 next/nextLabel】（继续往下写 / 去发行 /
//     待你定大纲 / 去处理…），而前端一次都没引用过。软件知道你该干什么，从来没说。
//   · 缺章、漏发、标着完本却没写完、模型跑不了省钱模式——这些今天全靠人工翻查才发现。
//
// 设计原则：【每条信息都要带着它的动作】。不报"523 章"，报"写到 525 章、12 章没发 → 去发"。
// 只报事实不给出口，等于把活儿又推回给作者。
const NOW_NEXT_ACT = {
  write: () => $('#btnCowrite')?.click(),
  watch: () => $('#logFeed')?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
  outline: () => $('#btnVolPlan')?.click(),
  review: () => $('#reviewBar')?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
  finale: () => $('#btnFinale')?.click(),
  publish: () => $('#btnPublish')?.click(),
};
const NOW_ISSUE_ACT = {
  cowrite: () => $('#btnCowrite')?.click(),
  read: () => $('#btnRead')?.click(),
  publish: () => $('#btnPublish')?.click(),
  finale: () => $('#btnFinale')?.click(),
  synopsis: () => $('#synText')?.focus(),
  settings: () => $('#writeModel')?.focus(),
  // 签约诊断的结论在 reviews/签约诊断.md——有就直接打开看，没有就跑一次
  signdiag: () => { if (CUR) openReaderAt(CUR, 'reviews/签约诊断.md').catch(() => $('#btnSignDiag')?.click()); },
  // 缺卷名：逐卷让模型按该卷正文/大纲起名（写回 bible 卷名清单），起完刷新此刻卡
  volname: async (act) => {
    if (!CUR) return;
    const vols = act?.vols || [];
    toast(`正在给第 ${vols.join('、')} 卷起名…`);
    const got = [], bad = [];
    for (const num of vols) {
      const r = await api('/api/book/gen-vol-name', 'POST', { book: CUR.slug, num, force: false }).catch((e) => ({ ok: false, error: e.message }));
      if (r?.ok) got.push(`第${num}卷《${r.name}》`); else bad.push(`第${num}卷：${r?.error || '失败'}`);
    }
    toast([got.length ? '已起名 ' + got.join('、') : '', bad.join('；')].filter(Boolean).join('　'));
    renderBoard(CUR.slug);
  },
};

async function renderBoard(slug) {
  const box = $('#wbBoard'); if (!box) return;
  box.innerHTML = '<div class="board-load">正在看这本书的情况…</div>';
  // 两个请求一起发：处境（dashboard）和体检（checkup）。
  // 任一失败都不能让整张卡消失——宁可少一块，也别让作者对着"暂不可用"发呆。
  const [d, chk] = await Promise.all([
    api('/api/book/dashboard?book=' + encodeURIComponent(slug)).catch(() => null),
    api('/api/book/checkup?book=' + encodeURIComponent(slug)).catch(() => null),
  ]);
  if (!d) { box.innerHTML = '<div class="board-load">这本书的情况读不出来（引擎没响应？）</div>'; return; }

  const wan = (d.words / 10000);
  const wanTxt = wan >= 1 ? wan.toFixed(1) + '万字' : Math.round(d.words) + '字';
  // 卷名带上。它一直是有的（AI 生成后写回 bible 的「卷名清单」），可之前没有一条路通到界面，
  // 作者看到的只有「卷1/12」——自己书的卷叫什么名字得去翻 bible 才知道。
  const volTxt = d.curVol
    ? '卷' + d.curVol + (d.plannedVolumes ? '/' + d.plannedVolumes : '') + (d.curVolName ? `《${d.curVolName}》` : '')
    : '筹备中';
  const pct = d.plannedChapters ? d.progress : null;

  // 一句话说清处境——把状态、写到哪、多少字合成人话，而不是四个孤立的数字格子
  const line = `${esc(d.status || '连载中')} · ${esc(volTxt)} · 写到第 ${d.chapters} 章 · ${esc(wanTxt)}`;

  // 异常条：硬伤/提醒排在前，每条自带一个按钮
  const items = (chk?.items || []);
  const issuesHtml = items.length
    ? `<div class="now-issues">` + items.map((it, i) =>
        `<div class="now-issue ${esc(it.level)}">` +
          `<span class="ni-dot"></span>` +
          `<span class="ni-text">${esc(it.text)}</span>` +
          (it.action ? `<button class="btn tiny ni-act" data-issue="${i}">${esc(it.action.label)}</button>` : '') +
        `</div>`).join('') + `</div>`
    : `<div class="now-clean">✓ 没发现问题</div>`;

  box.innerHTML =
    `<div class="now-card">` +
      `<div class="now-line">${line}</div>` +
      (pct != null ? `<div class="bd-bar"><i style="width:${pct}%"></i></div><div class="bd-pct">${pct}% · 目标约 ${d.plannedChapters} 章</div>` : '') +
      issuesHtml +
      `<div class="now-foot">` +
        `<button class="btn primary now-next" id="nowNext">${esc(d.nextLabel || '继续往下写')} ▸</button>` +
        `<span class="now-meta">${d.participation ? ({ auto: '🤖 放手写', volume: '🧭 卷口把关', chapter: '✍️ 盯着写' }[d.participation] || '') : ''} · 用量 ${fmtTok(d.tokens || 0)}</span>` +
      `</div>` +
    `</div>`;

  // 主行动：直接用后端算出来的 next——这就是"软件知道你该干什么"那一条，终于说出口了
  const nn = $('#nowNext');
  if (nn) nn.onclick = () => { (NOW_NEXT_ACT[d.next] || NOW_NEXT_ACT.write)(); };
  box.querySelectorAll('.ni-act').forEach((b) => {
    b.onclick = () => {
      const it = items[Number(b.dataset.issue)];
      const fn = it?.action && NOW_ISSUE_ACT[it.action.kind];
      if (fn) fn(it.action);
    };
  });
}

function showWriteView() {
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  $('#view-write').classList.remove('hidden');
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
}
function taskStartWrite() {
  taskStart({
    kind: 'write',
    label: '写作中' + (CUR && CUR.title ? ' ·《' + CUR.title + '》' : ''),
    onStop: stopWriting,
  });
}
function setWriting(on) {
  if (on) { STOP_DRAINING = false; $('#btnStop').textContent = '■ 停止'; }
  WRITING = !!on;
  if (on) taskStartWrite(); else taskEnd('write');
  $('#btnStart').disabled = on; $('#btnStop').disabled = !on;
  $('#writeStatus').textContent = on ? '写作中' : '未开始';
  $('#writeStatus').classList.toggle('on', on);
  $('#mirrorDot').style.display = on ? '' : 'none';
  // 镜像面板平时折叠（那块地方让给功能），一开写就自动展开——否则用户看不见 AI 在干什么。
  // 只在「开始」时强制展开，停下来不自动收：写完了人通常还要回头翻镜像里的最后几段。
  if (on) { const mp = $('#mirrorPanel'); if (mp && !mp.open) mp.open = true; }
}

// —— 网页版写作：账号选择器（只在选中「网页版」模型时出现）——
// 网页版写作要驱动一个已登录该聊天站点（千问/豆包/ChatGPT/Claude）的 Unzoo 账号窗口。
let WEB_PROFILES = null;   // 缓存 /api/unzoo/profiles 账号列表
function isWebModel(id) { return (STATE.models || []).find(m => m.id === id)?.kind === 'web'; }
function webProfileKey(slug) { return 'storyalter:webProfile:' + slug; }
async function syncWebProfileUI() {
  const wrap = $('#webProfileWrap'); if (!wrap) return;
  const web = isWebModel($('#writeModel').value);
  wrap.classList.toggle('hidden', !web);
  if (!web) return;
  const sel = $('#webProfile');
  if (!WEB_PROFILES) {
    try { const r = await api('/api/unzoo/profiles', 'POST', {}); WEB_PROFILES = r.profiles || []; }
    catch { WEB_PROFILES = []; }
  }
  const b = (STATE.books.find(x => x.slug === CUR?.slug)) || CUR || {};
  const remembered = (CUR && localStorage.getItem(webProfileKey(CUR.slug)))
    || b.webProfilePath || (b.publish || {}).profilePath || '';
  if (!WEB_PROFILES.length) {
    sel.innerHTML = '<option value="">（未发现 Unzoo 账号，请先在 Unzoo 里登录千问/豆包）</option>';
    return;
  }
  sel.innerHTML = WEB_PROFILES.map(p => {
    const label = p.dir && p.dir !== p.name ? `${p.name} · ${p.dir}` : p.name;
    const tag = p.running ? '○运行中' : '·未启动';
    return `<option value="${esc(p.path)}" ${p.path === remembered ? 'selected' : ''}>${esc(label)}（${tag}）</option>`;
  }).join('');
}
$('#writeModel').addEventListener('change', syncWebProfileUI);
// 参与度实时切换（写作前/中均可，立即生效）
$('#writeMode') && $('#writeMode').addEventListener('change', async () => {
  if (!CUR) return;
  const level = $('#writeMode').value;   // auto | volume | chapter
  if (CUR) CUR.participation = level;
  try {
    await api('/api/book/participation', 'POST', { book: CUR.slug, level });
    toast(level === 'chapter' ? '参与度 → 盯着写（每批我先过）' : level === 'volume' ? '参与度 → 卷口把关（开新卷停下让我定大纲）' : '参与度 → 放手写（全自动）');
  } catch (e) { toast('切换失败：' + e.message); }
});
$('#webProfile')?.addEventListener('change', () => {
  if (CUR && $('#webProfile').value) localStorage.setItem(webProfileKey(CUR.slug), $('#webProfile').value);
});

$('#btnBack').addEventListener('click', () => { closeStream(); showView('shelf'); refresh(); });

// 无状态省钱模式：【默认开·已固化为标准写法】——每章全新进程+精准上下文包，成本恒定；
// 关掉才回长驻会话模式(越写越贵)。记住选择；想关必须过一次警告确认。
const NS_STATELESS_KEY = 'ns_stateless_default';
(function initStateless() {
  const saved = localStorage.getItem(NS_STATELESS_KEY);
  const on = saved === null ? true : saved === '1';   // 默认开
  $('#statelessMode').checked = on;
  $('#slBatchWrap').classList.toggle('hidden', !on);
})();
$('#statelessMode').addEventListener('change', () => {
  const on = $('#statelessMode').checked;
  if (!on && !confirm('关掉「无状态省钱模式」= 回到长驻会话模式：会话越写越大、成本随书长度上涨，长篇会贵一个数量级、还更容易漂移。\n\n确定要关吗？（默认强烈建议保持开启）')) {
    $('#statelessMode').checked = true; return;   // 取消关闭，保持开
  }
  localStorage.setItem(NS_STATELESS_KEY, on ? '1' : '0');
  $('#slBatchWrap').classList.toggle('hidden', !on);
});
$('#btnStart').addEventListener('click', async () => {
  if (!CUR) return;
  const model = $('#writeModel').value;
  const isWeb = (STATE.models || []).find(m => m.id === model)?.kind === 'web';
  const isApi = (STATE.models || []).find(m => m.id === model)?.kind === 'api';
  if (!isWeb && !isApi) {
    const ok = await ensureModelAuthReady(model, () => $('#btnStart').click());
    if (!ok) return;
  }
  $('#btnStart').disabled = true; $('#writeStatus').textContent = '启动中…';
  const stateless = $('#statelessMode').checked;
  try {
    if (isApi) {
      // API 写作：直连智谱/DeepSeek/通义 API 写小说，模型直接返回整段→引擎解析落盘（批数复用无状态那个输入）。
      const batches = Math.max(1, parseInt($('#statelessBatches').value, 10) || 3);
      const nm = (STATE.models || []).find(m => m.id === model)?.name || model;
      const r = await api('/api/book/api-write', 'POST', { book: CUR.slug, provider: model.replace(/^api-/, ''), batches });
      $('#mirror').textContent = '🔌 API 写作运行中（直连大模型接口写作、解析落盘，无窗口镜像）。进度见下方日志。';
      setWriting(true); openStream(CUR.slug);
      toast(`API 写作启动：${nm}（${batches} 批）`);
    } else if (isWeb) {
      // 网页版写作：驱动 通义千问/豆包/ChatGPT/Claude 网页版，模型只吐文字→引擎抓正文自己落盘（批数复用无状态那个输入）。
      const batches = Math.max(1, parseInt($('#statelessBatches').value, 10) || 3);
      const nm = (STATE.models || []).find(m => m.id === model)?.name || model;
      const webProfile = $('#webProfile')?.value || '';
      if (!webProfile) { toast('请先选一个已登录该聊天站点的「网页账号（Unzoo）」'); setWriting(false); $('#btnStart').disabled = false; $('#writeStatus').textContent = '未开始'; return; }
      localStorage.setItem(webProfileKey(CUR.slug), webProfile);
      await api('/api/book/web-write', 'POST', { book: CUR.slug, adapterId: model.replace(/^web-/, ''), batches, profilePath: webProfile });
      $('#mirror').textContent = '🌐 网页版写作运行中（驱动网页聊天框写作、抓正文落盘，无窗口镜像）。进度见下方日志。';
      setWriting(true); openStream(CUR.slug);
      toast(`网页版写作启动：${nm}（${batches} 批）`);
    } else if (stateless) {
      const batches = Math.max(1, parseInt($('#statelessBatches').value, 10) || 3);
      const r = await api('/api/book/stateless-start', 'POST', { book: CUR.slug, model: $('#writeModel').value, batches, participation: $('#writeMode').value });
      $('#mirror').textContent = '♻️ 无状态省钱模式运行中（无窗口镜像）。进度见下方日志：每批全新进程写作，写完即弃会话。';
      setWriting(true); openStream(CUR.slug);
      toast(r.untilTarget ? '无状态模式：写到目标章数（可随时停）' : `无状态模式：写 ${batches} 批`);
    } else {
      const participation = $('#writeMode').value;   // auto | volume | chapter
      await api('/api/write', 'POST', { book: CUR.slug, model: $('#writeModel').value, task: $('#writeTask').value, participation });
      if (CUR) CUR.participation = participation;
      setWriting(true); openStream(CUR.slug);
      toast(participation === 'chapter' ? '已开写 · 盯着写（每批写完停下等你）' : participation === 'volume' ? '已开写 · 卷口把关（开新卷时停下让你定大纲）' : '已开写 · 放手写（全自动）');
    }
  } catch (e) { toast('启动失败：' + e.message); setWriting(false); }
});
// 写作模式热切换（提前选或写作中随时切）：立即生效，无需重开窗口
$('#writeMode').addEventListener('change', async () => {
  if (!CUR) return;
  const mode = $('#writeMode').value === 'review' ? 'review' : 'auto';
  try {
    await api('/api/book/review-mode', 'POST', { book: CUR.slug, mode });
    CUR.writeMode = mode; const b = STATE.books.find(x => x.slug === CUR.slug); if (b) b.writeMode = mode;
    if (mode === 'auto') hideReviewBar();
    toast(mode === 'review' ? '已切到逐批审核：下一批写完会停下等你' : '已切到全自动：连续写作不再停顿');
  } catch (e) { toast('切换失败：' + e.message); }
});
// 停写作：第一次点=优雅停止（写完当前批次），再点一次=立即停。任务条和 #btnStop 走同一个。
async function stopWriting() {
  if (!CUR) return;
  try {
    const r = await api('/api/stop', 'POST', { book: CUR.slug, force: STOP_DRAINING });
    if (r.mode === 'draining') {
      STOP_DRAINING = true; $('#btnStop').textContent = '■ 立即停止';
      taskProgress({ text: '优雅停止中：写完当前批次（再点一次=立即停）' });
      toast('已请求优雅停止：写完当前批次后自动关闭（再点一次=立即停止）');
    } else {
      STOP_DRAINING = false; $('#btnStop').textContent = '■ 停止';
      setWriting(false); closeStream(); toast('已停止并关闭窗口');
    }
  } catch (e) { toast(e.message); }
}
$('#btnStop').addEventListener('click', () => taskStopVia('write', stopWriting));
// 切换模型即持久化到 book.model（卡片/下次默认值/续写都跟上）。运行中的旧窗口换不了模型，提示需重开。
$('#writeModel').addEventListener('change', async () => {
  if (!CUR) return;
  const model = $('#writeModel').value;
  try {
    const r = await api('/api/book/set-model', 'POST', { book: CUR.slug, model });
    CUR.model = model;
    const b = STATE.books.find(x => x.slug === CUR.slug); if (b) b.model = model;
    if (r.needReopen) toast(`已切到 ${modelName(model)}：当前窗口在跑 ${modelName(r.liveModel)}，点“写作/续写”会停旧窗口用新模型重开`);
    else toast('默认模型已切到 ' + modelName(model));
  } catch (e) { toast('切换模型失败：' + e.message); }
});
// ---------- 复检 ----------
function openReview() {
  if (!CUR) return;
  $('#rvErr').textContent = '';
  // 取最新的书(含 stats: volumes / maxChapter / chapters)
  const b = STATE.books.find(x => x.slug === CUR.slug) || CUR;
  const st = b.stats || {};
  const vols = st.volumes || [];
  const maxCh = st.maxChapter || st.chapters || 0;
  $('#rvBookInfo').textContent = `（共 ${st.chapters || 0} 章` + (vols.length ? ` · ${vols.length} 卷` : '') + '）';
  $('#rvVol').innerHTML = vols.length ? vols.map(v => `<option value="${esc(v)}">${esc(v)}</option>`).join('') : '<option value="">（无分卷目录）</option>';
  $('#rvFrom').value = 1; $('#rvTo').value = maxCh || '';
  $('#rvRangeType').value = 'all'; rvSync();
  $('#reviewModal').classList.remove('hidden');
}
function rvSync() {
  const t = $('#rvRangeType').value;
  $('#rvVolWrap').classList.toggle('hidden', t !== 'vol');
  $('#rvChapWrap').classList.toggle('hidden', t !== 'chap');
  $('#rvRecentWrap').classList.toggle('hidden', t !== 'recent');
}
function rvRange() {
  const t = $('#rvRangeType').value;
  if (t === 'all') return '全书';
  if (t === 'vol') return $('#rvVol').value || '全书';
  if (t === 'recent') return '最近' + (Number($('#rvRecent').value) || 10) + '章';
  // chap：零填充三位
  const pad = n => String(Math.max(1, Number(n) || 1)).padStart(3, '0');
  return pad($('#rvFrom').value) + '-' + pad($('#rvTo').value);
}
$('#btnReview').addEventListener('click', openReview);

// ---------- 🤝 共创模式（你出主意 · AI 逐章）----------
const CW_MODELS = ['agy', 'claude', 'codex', 'gemini', 'qwen', 'qoder'];   // 能开【可见窗口】的强 CLI（与 src/cowrite.mjs 对齐）
// 共创里两类活对模型要求不同：出主意/写一章只要能出文本（API 与本地模型都行），
// 只有「连写 3–5 章」要开可见窗口、非 CLI 不可。所以下拉不能只列 CLI。
const cwIsWindowModel = (id) => CW_MODELS.includes(id);
const cwIsApiModel = (id) => (STATE.models || []).find(m => m.id === id)?.kind === 'api';
function cwNextNum() {
  const b = STATE.books.find(x => x.slug === CUR?.slug) || CUR || {};
  const st = b.stats || {};
  return (st.maxChapter || st.chapters || 0) + 1;
}
function openCowrite() {
  if (!CUR) return;
  // 模型下拉：能开窗口的 CLI + 能出文本的 API/本地模型（后者走无头模式，见下方按钮提示）
  const avail = (STATE.models || []).filter(m => (CW_MODELS.includes(m.id) || m.kind === 'api') && m.available);
  if (!avail.length) { toast('共创模式需要 claude/codex 这类 CLI，或任一 API 模型（含本地 Ollama），但一个都没有'); return; }
  // 优先选本书当前模型，其次选 CLI（能看见窗口），没有 CLI 时退到 API/本地
  const prefer = (CUR.model && avail.some(m => m.id === CUR.model) ? CUR.model : null)
    || CW_MODELS.find(id => avail.some(m => m.id === id))
    || avail[0].id;
  $('#cwModel').innerHTML = avail.map(m => `<option value="${m.id}" ${m.id === prefer ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  $('#cwChapInfo').textContent = '下一章：第 ' + cwNextNum() + ' 章';
  // 探索式(freehand)：本书没有任何大纲，剧情由作者一段段给 → 主按钮换成「连写 3–5 章」，文案跟着换
  const free = CUR.planMode === 'freehand';
  $('#cwIntentLabel').textContent = free
    ? '✍️ 这一段的故事情节（AI 会自己判断该拆成 3–5 章连着写；写得越具体越不跑偏）'
    : '✍️ 本章我的要求（人物、情节、走向、结尾——你说了算，写得越具体 AI 越不跑偏）';
  $('#cwBatchBtn').classList.toggle('primary', free);
  cwSyncModelHint();
  $('#cwModel').onchange = cwSyncModelHint;
  $('#cwWriteBtn').classList.toggle('primary', !free);
  $('#cwAsk').value = ''; $('#cwIntent').value = '';
  $('#cwIdeaBox').classList.add('hidden'); $('#cwIdeaBox').textContent = '';
  $('#cwOut').classList.add('hidden'); $('#cwOut').textContent = '';
  $('#cwSaved').textContent = ''; $('#cwErr').textContent = ''; $('#cwIdeaHint').textContent = '';
  $('#cwRedoBtn').disabled = true; $('#cwReadBtn').disabled = true; CW_LAST_REL = '';
  $('#cowriteModal').classList.remove('hidden');
}
$('#btnCowrite').addEventListener('click', openCowrite);
$('#cwClose').addEventListener('click', () => $('#cowriteModal').classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#cowriteModal').addEventListener('click', (e) => { if (e.target === $('#cowriteModal')) $('#cowriteModal').classList.add('hidden'); });

// 按当前选的模型调整界面：API/本地模型开不了可见窗口 →「连写 3–5 章」不可用，
// 单章改走无头模式（照样落盘，只是看不见窗口）。把这件事在界面上说清楚，别让用户点了才知道。
function cwSyncModelHint() {
  const id = $('#cwModel').value;
  const api = cwIsApiModel(id);
  const bBtn = $('#cwBatchBtn');
  if (bBtn) {
    bBtn.disabled = api;
    bBtn.title = api ? '「连写 3–5 章」需要能开可见窗口的 CLI 模型（claude/codex/gemini/qwen/qoder）' : '';
    bBtn.style.opacity = api ? '.45' : '';
  }
  const tip = $('#cwModelTip');
  if (tip) {
    tip.textContent = api
      ? '本地/API 模型走【无头模式】：照样按你的要求写这一章并落盘，只是没有实时窗口可看。「连写 3–5 章」需要 CLI 模型。'
      : '';
    tip.classList.toggle('hidden', !api);
  }
}

$('#cwIdeaBtn').addEventListener('click', async () => {
  if (!CUR) return;
  const mid = $('#cwModel').value;
  if (!cwIsApiModel(mid) && !(await ensureModelAuthReady(mid, () => $('#cwIdeaBtn').click()))) return;
  const ask = $('#cwAsk').value.trim() || '结合本书设定与前文，给下一章出 2–3 个冲突最强、最抓人的剧情走向方案';
  const btn = $('#cwIdeaBtn'); const old = btn.textContent; btn.disabled = true; btn.textContent = '思考中…（可能 1 分钟）';
  $('#cwIdeaHint').textContent = ''; $('#cwErr').textContent = '';
  try {
    const r = await api('/api/book/cowrite-idea', 'POST', { book: CUR.slug, model: mid, ask });
    const ideas = (r.ideas || '').trim();
    // 直接把主意填进【本章我的要求】这个可编辑框——你在这里删改成本章要求，再点"写这一章"。
    const box = $('#cwIntent');
    const cur = box.value.trim();
    box.value = cur ? (cur + '\n\n—— AI 的主意（挑你要的、删掉不要的）——\n' + ideas) : ideas;
    box.focus();
    // 光标移到末尾，方便接着改
    try { box.selectionStart = box.selectionEnd = box.value.length; box.scrollTop = box.scrollHeight; } catch {}
    // 旧的只读建议框不再用（内容已进可编辑框，不再"藏"起来）
    $('#cwIdeaBox').classList.add('hidden'); $('#cwIdeaBox').textContent = '';
    $('#cwIdeaHint').textContent = '✅ 已填进下面「本章我的要求」——改成你要的走向，再点“写这一章”';
  } catch (e) {
    $('#cwErr').textContent = '出主意失败：' + e.message;
    if (!cwIsApiModel(mid) && isAuthErrorText(e.message)) {
      openAuthGuide(mid, { onDone: () => $('#cwIdeaBtn').click() });
    }
  }
  finally { btn.disabled = false; btn.textContent = old; }
});

async function cwDoWrite(redoLast) {
  if (!CUR) return;
  const intent = $('#cwIntent').value.trim();
  if (!intent) { $('#cwErr').textContent = '先写「本章我的要求」'; return; }
  const wBtn = $('#cwWriteBtn'), rBtn = $('#cwRedoBtn');
  const oldW = wBtn.textContent; wBtn.disabled = true; rBtn.disabled = true;
  wBtn.textContent = redoLast ? '重写中…' : '写作中…';
  $('#cwErr').textContent = '';
  const mid = $('#cwModel').value;
  const isApi = cwIsApiModel(mid);
  const slowModel = /claude|gemini/i.test(mid);
  $('#cwSaved').textContent = (redoLast ? '🔄 正在重写这一章' : '⏳ AI 正在创作这一章')
    + (isApi
        ? '——本地/API 模型走无头模式，没有窗口可看，写完直接落盘。'
          + (/^api-local$/.test(mid) ? '（本地 14B 单章约 3–6 分钟）' : '（约 1–3 分钟）')
        : '——会弹出一个终端窗口，你可以【在窗口里实时看它写】。'
          + (slowModel ? '（Claude/Gemini 较慢，可能 5–15 分钟；想更快可换 codex）' : '（约 1–5 分钟）'))
    + ' 写完这里会显示正文供你阅读。App 不会卡，可先干别的。';
  try {
    const r = await api('/api/book/cowrite-chapter', 'POST', {
      book: CUR.slug, model: $('#cwModel').value, intent,
      useLastEnding: $('#cwUseLast').checked, redoLast: !!redoLast,
    });
    // 把写好的正文完整显示出来【供你先阅读】——不催你写下一章。
    $('#cwOut').textContent = r.body || '';
    $('#cwOut').classList.remove('hidden');
    $('#cwOut').scrollTop = 0;   // 从头开始读
    $('#cwSaved').innerHTML = `✅ 第 ${r.num} 章《${esc(r.title)}》已写好并保存（约 ${r.words} 字）。<b>请先阅读上面的正文↑</b>。满意后——在下面「本章我的要求」写<b>下一章</b>的要求再点“写这一章”；不满意点“🔄 重写这一章”。`;
    // 清空要求框：避免拿上一章的要求误写下一章（你读完再写新的要求）
    $('#cwIntent').value = '';
    // 记住这一章路径，允许"舒适阅读本章"
    CW_LAST_REL = r.rel || '';
    $('#cwReadBtn').disabled = !CW_LAST_REL;
    // 刷新书的 stats（章号推进），更新“下一章”
    await refresh();
    $('#cwChapInfo').textContent = '下一章：第 ' + (r.num + 1) + ' 章（读完满意再写）';
    rBtn.disabled = false;   // 可对刚写的这章重写
    toast(`共创：第 ${r.num} 章已写好，请先阅读`);
  } catch (e) { $('#cwErr').textContent = '写作失败：' + e.message; rBtn.disabled = false; }
  finally { wBtn.disabled = false; wBtn.textContent = oldW; }
}
// 一段情节 → AI 自拆 3–5 章连写（探索式主写法；粗罗盘书也能用）
async function cwDoBatch() {
  if (!CUR) return;
  const plot = $('#cwIntent').value.trim();
  if (!plot) { $('#cwErr').textContent = '先写这一段的故事情节（AI 会据它拆成 3–5 章）'; return; }
  const bBtn = $('#cwBatchBtn'), wBtn = $('#cwWriteBtn'), rBtn = $('#cwRedoBtn');
  const oldB = bBtn.textContent;
  bBtn.disabled = true; wBtn.disabled = true; rBtn.disabled = true; bBtn.textContent = '连写中…';
  $('#cwErr').textContent = '';
  const slowModel = /claude|gemini/i.test($('#cwModel').value);
  $('#cwSaved').textContent = '⏳ AI 正在按你这段情节连写 3–5 章——会弹出一个终端窗口，你可以【在窗口里实时看它写】。'
    + (slowModel ? '（Claude/Gemini 一批可能 20–45 分钟；想更快可换 codex）' : '（约 5–25 分钟）')
    + ' 写完这里会显示全部正文。App 不会卡，可先干别的。';
  try {
    const r = await api('/api/book/cowrite-batch', 'POST', {
      book: CUR.slug, model: $('#cwModel').value, plot, useLastEnding: $('#cwUseLast').checked,
    });
    const chs = r.chapters || [];
    $('#cwOut').textContent = chs.map(c => `——— 第 ${c.num} 章 《${c.title}》（约 ${c.words} 字）———\n\n${c.body}`).join('\n\n\n');
    $('#cwOut').classList.remove('hidden'); $('#cwOut').scrollTop = 0;
    $('#cwSaved').innerHTML = `✅ 这一段已写成 <b>${chs.length}</b> 章（第 ${r.startNum}–${r.endNum} 章）并保存。<b>请先阅读上面的正文↑</b>。满意后——在下面写<b>下一段情节</b>再点“连写 3–5 章”。`;
    $('#cwIntent').value = '';
    CW_LAST_REL = chs.length ? chs[chs.length - 1].rel : '';
    $('#cwReadBtn').disabled = !CW_LAST_REL;
    await refresh();
    $('#cwChapInfo').textContent = '下一章：第 ' + ((r.endNum || 0) + 1) + ' 章（读完满意再给下一段）';
    toast(`已按你这段情节写好 ${chs.length} 章，请先阅读`);
  } catch (e) { $('#cwErr').textContent = '连写失败：' + e.message; }
  finally { bBtn.disabled = false; wBtn.disabled = false; bBtn.textContent = oldB; }
}
$('#cwBatchBtn') && $('#cwBatchBtn').addEventListener('click', cwDoBatch);
$('#cwWriteBtn').addEventListener('click', () => cwDoWrite(false));
$('#cwRedoBtn').addEventListener('click', () => cwDoWrite(true));
let CW_LAST_REL = '';   // 刚写好的这一章路径，供"舒适阅读本章"跳转
$('#cwReadBtn').addEventListener('click', () => {
  if (!CUR || !CW_LAST_REL) return;
  $('#cowriteModal').classList.add('hidden');   // 关弹窗，进舒适阅读器并跳到这一章
  openReaderAt(CUR, CW_LAST_REL);
});

$('#rvRangeType').addEventListener('change', rvSync);
$('#rvClose').addEventListener('click', () => $('#reviewModal').classList.add('hidden'));
$('#rvCancel').addEventListener('click', () => $('#reviewModal').classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#reviewModal').addEventListener('click', (e) => { if (e.target === $('#reviewModal')) $('#reviewModal').classList.add('hidden'); });
$('#rvStart').addEventListener('click', async () => {
  if (!CUR) return;
  const dims = [];
  if ($('#rvLogic').checked) dims.push('logic');
  if ($('#rvStyle').checked) dims.push('style');
  if ($('#rvPlaus').checked) dims.push('plausibility');
  if ($('#rvPace')?.checked) dims.push('pace');
  if (!dims.length) { $('#rvErr').textContent = '至少选一个维度'; return; }
  const range = rvRange();
  const model = (STATE.books.find(b => b.slug === CUR.slug) || CUR).model || STATE.config.defaultModel;
  $('#rvStart').disabled = true; $('#rvErr').textContent = '启动复检…';
  try {
    // note = 重点要求：buildReviewInstruction 一直支持，之前前端没传 → 想让它"只处理报告里的某一条"
    // 就只能绕去重写弹窗。填了它才能拿着复检报告一条一条地改。
    const note = $('#rvNote')?.value.trim() || '';
    const r = await api('/api/book/review', 'POST', { book: CUR.slug, range, dims, model, note });
    $('#reviewModal').classList.add('hidden'); $('#rvStart').disabled = false;
    setWriting(true); openStream(CUR.slug);
    toast(r.mode === 'inserted' ? '已穿插复检：' + range : '复检已开始：' + range);
  } catch (e) { $('#rvErr').textContent = '失败：' + e.message; $('#rvStart').disabled = false; }
});

// ---------- 简介 ----------
// 简介框长在【写作台】里，但番茄建书是在【发布弹窗】里读它 —— 只要 CUR 换了书而框没跟着换，
// 就会拿上一本的简介去建这一本的书（书名对、简介是别人的）。所以给框绑一个 slug：
// 填的时候记下这段简介属于谁，读/存的时候一律以它为准，不信任 CUR。
function setSynopsisBox(book) {
  const el = $('#synText'); if (!el) return;
  el.value = book?.synopsis || '';
  el.dataset.slug = book?.slug || '';
}
// 取"确实属于 slug 这本书"的简介：框里的 slug 对得上就用框里的（含用户刚手改的），否则用书自己的存档。
function synopsisFor(slug) {
  const el = $('#synText');
  if (el && el.dataset.slug === slug) return (el.value || '').trim();
  const b = STATE.books.find(x => x.slug === slug);
  return ((b && b.synopsis) || '').trim();
}
$('#btnGenSyn').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#btnGenSyn'); const old = btn.textContent; btn.disabled = true; btn.textContent = '生成中…';
  try {
    const slug = CUR.slug;
    const r = await api('/api/book/synopsis', 'POST', { book: slug });
    const b = STATE.books.find(x => x.slug === slug); if (b) b.synopsis = r.synopsis;
    if (CUR.slug === slug) { CUR.synopsis = r.synopsis; setSynopsisBox({ slug, synopsis: r.synopsis }); }   // 生成期间用户换了书就别覆盖框
    toast(`简介已生成（${r.synopsis.length}字 · ${modelName(r.model)}）`);
  } catch (e) { toast('生成失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#btnCopySyn').addEventListener('click', async () => {
  const t = $('#synText').value.trim(); if (!t) { toast('简介为空'); return; }
  try { await navigator.clipboard.writeText(t); toast('简介已复制'); }
  catch { $('#synText').select(); document.execCommand && document.execCommand('copy'); toast('简介已复制'); }
});
// 手改后失焦自动保存
$('#synText').addEventListener('blur', async () => {
  // 存回【框上记的那本书】，不是 CUR —— 否则 CUR 被发布弹窗切走后，一次失焦就把上一本的简介写进新书里。
  const slug = $('#synText').dataset.slug || '';
  if (!slug) return;
  const b = STATE.books.find(x => x.slug === slug);
  const t = $('#synText').value.trim();
  if (t === ((b && b.synopsis) || '')) return;
  try {
    await api('/api/book/synopsis', 'POST', { book: slug, text: t });
    if (b) b.synopsis = t;
    if (CUR && CUR.slug === slug) CUR.synopsis = t;
  } catch (e) { toast('简介保存失败：' + e.message); }
});

// ---------- 打开书目录 ----------
$('#btnOpenDir').addEventListener('click', async () => {
  if (!CUR) return;
  try { const r = await api('/api/book/open-dir', 'POST', { book: CUR.slug }); toast('已打开目录：' + r.dir); }
  catch (e) { toast('打开失败：' + e.message); }
});

// ---------- 重写 ----------
// 「重写」有两个弹窗（rewriteModal/rwGo 与 chRewriteModal/crGo），界面优化里要合并掉一个。
// 所以这一段的每处取用都做存在性判断：另一个被摘掉时静默跳过，别在这儿抛异常把整页 JS 打断。
$('#btnRewrite')?.addEventListener('click', () => {
  if (!CUR || !$('#rewriteModal')) return;
  $('#rwErr').textContent = ''; $('#rwMode').value = 'range'; $('#rwRange').value = ''; $('#rwNote').value = '';
  clearModalResult('rw');
  $('#rwRangeWrap')?.classList.remove('hidden');
  $('#rewriteModal').classList.remove('hidden');
});
$('#rwMode')?.addEventListener('change', () => { $('#rwRangeWrap')?.classList.toggle('hidden', $('#rwMode').value !== 'range'); });
$('#rwClose')?.addEventListener('click', () => $('#rewriteModal')?.classList.add('hidden'));
$('#rwCancel')?.addEventListener('click', () => $('#rewriteModal')?.classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#rewriteModal').addEventListener('click', (e) => { if (e.target === $('#rewriteModal')) $('#rewriteModal').classList.add('hidden'); });
$('#rwGo')?.addEventListener('click', async () => {
  if (!CUR) return;
  const mode = $('#rwMode').value;
  const range = $('#rwRange').value.trim();
  const note = $('#rwNote').value.trim();
  const useReviews = $('#rwUseReviews')?.checked !== false;
  // 范围可以留空——那表示"让它自己从复检报告里找出该重写哪些章"。
  // 但前提是勾了「按复检报告重写」：既不填范围、又不让它读报告，就真的没有任何依据可循了。
  if (mode === 'range' && !range && !useReviews) {
    $('#rwErr').textContent = '要么填重写范围（如 001-008 或 卷01），要么勾上「按复检报告重写」让它自己找问题章节';
    return;
  }
  if (mode === 'range' && !range && !confirm('范围留空：将由 AI 通读复检报告，自己找出仍未解决的问题章节并整章重写（一次最多 10 章，开始前自动 git 存档）。确定？')) return;
  if (mode === 'reproject' && !confirm('整本重立项会让作者从头重写 bible+大纲+全部正文（旧内容已 git 存档可回退）。确定？')) return;
  const rwGoBtn = $('#rwGo'); if (rwGoBtn) rwGoBtn.disabled = true;
  $('#rwErr').textContent = '准备中…';
  try {
    const url = mode === 'reproject' ? '/api/book/reproject' : '/api/book/rewrite';
    // useReviews：让重写指令自己去 reviews/ 里找本范围相关的条目当必办清单。
    // 之前这条链是断的——复检把问题写进报告，重写却不知道报告存在，只能靠人复制粘贴。
    const r = await api(url, 'POST', { book: CUR.slug, range, note, useReviews });
    const msg = (r.mode === 'inserted' ? '已穿插重写指令' : '已开窗重写') + (r.snapshot ? '（已 git 存档 ' + r.snapshot + '）' : '');
    // 跑完不关窗：结论留在结果区，作者能看见存档号再自己关。没有结果区（老结构）才退回原来的"关窗"。
    if (!showModalResultText('rw', msg + (range ? '\n范围：' + range : '') + '\n进度见写作台的日志与实时镜像。')) {
      $('#rewriteModal')?.classList.add('hidden');
    }
    $('#rwErr').textContent = '';
    if (r.mode === 'started') { setWriting(true); openStream(CUR.slug); }
    toast(msg);
  } catch (e) { $('#rwErr').textContent = e.message; }
  finally { const g = $('#rwGo'); if (g) g.disabled = false; }
});

// ---------- 改书名 ----------
$('#btnRename').addEventListener('click', () => {
  if (!CUR) return;
  $('#rnErr').textContent = ''; $('#rnInput').value = CUR.title || '';
  $('#renameModal').classList.remove('hidden'); $('#rnInput').focus();
});
$('#rnClose').addEventListener('click', () => $('#renameModal').classList.add('hidden'));
$('#rnCancel').addEventListener('click', () => $('#renameModal').classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#renameModal').addEventListener('click', (e) => { if (e.target === $('#renameModal')) $('#renameModal').classList.add('hidden'); });
$('#rnInput').addEventListener('keydown', e => { if (e.key === 'Enter') $('#rnSave').click(); });
$('#rnSave').addEventListener('click', async () => {
  if (!CUR) return;
  const t = $('#rnInput').value.trim();
  if (!t) { $('#rnErr').textContent = '请输入新书名'; return; }
  if (t === CUR.title) { $('#renameModal').classList.add('hidden'); return; }
  $('#rnSave').disabled = true; $('#rnErr').textContent = '改名中…';
  try {
    const r = await api('/api/book/rename', 'POST', { book: CUR.slug, title: t });
    CUR.title = r.title; const b = STATE.books.find(x => x.slug === CUR.slug); if (b) b.title = r.title;
    $('#writeTitle').textContent = '《' + r.title + '》';
    renderHeadCover(CUR);
    $('#renameModal').classList.add('hidden');
    toast(`已改名为《${r.title}》（改写 ${r.touched} 个文件，全书生效）`);
    refresh();
  } catch (e) { $('#rnErr').textContent = e.message; }
  finally { $('#rnSave').disabled = false; }
});

// ---------- 发布番茄 ----------
let PB_PROFILES = [];   // 缓存 Unzoo 账号列表(含权威 profile_path)
// 时间下拉：每半小时一档（00:00…23:30），值即番茄需要的 HH:MM
(function buildTimeOptions() {
  const sel = $('#pbTime'); if (!sel) return;
  let html = '<option value="">（平台默认）</option>';
  for (let h = 0; h < 24; h++) for (const mm of ['00', '30']) {
    const v = String(h).padStart(2, '0') + ':' + mm;
    html += `<option value="${v}">${v}</option>`;
  }
  sel.innerHTML = html;
})();
function pbTodayStr() { const d = new Date(); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); }
// 日期下拉：立即发 + 今天起未来 30 天（带 周X），值=YYYY-MM-DD。WebView2 原生 type=date 常不弹日历，用下拉最稳。
(function buildDateOptions() {
  const sel = $('#pbDate'); if (!sel) return;
  const wk = ['日', '一', '二', '三', '四', '五', '六'];
  let html = '<option value="">立即发（不预约）</option>';
  const base = new Date();
  for (let i = 0; i < 31; i++) {
    const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + i);
    const v = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    const rel = i === 0 ? '今天 ' : i === 1 ? '明天 ' : i === 2 ? '后天 ' : '';
    html += `<option value="${v}">${rel}${d.getMonth() + 1}月${d.getDate()}日 周${wk[d.getDay()]}</option>`;
  }
  sel.innerHTML = html;
})();
function pbPlatform() {
  return ($('#pbPlatform')?.value === 'qidian') ? 'qidian' : 'fanqie';
}
function pbPlatformLabel(plat) {
  return (plat || pbPlatform()) === 'qidian' ? '起点中文网' : '番茄小说';
}
function pbApplyPlatformUI() {
  const isQd = pbPlatform() === 'qidian';
  const titleEl = $('#pbModalTitle');
  const hintEl = $('#pbModalHint');
  const bookLbl = $('#pbBookLabel');
  const intLbl = $('#pbIntervalLabel');
  if (titleEl) titleEl.textContent = isQd ? '📘 发布到起点中文网' : '📤 发布到番茄';
  if (hintEl) {
    hintEl.innerHTML = isQd
      ? '通过已登录的 Unzoo 浏览器驱动起点作家专区（<code>write.qq.com</code>）。<b>默认使用定时发布错峰排期</b>或<b>先存草稿箱</b>，每章均先保存草稿再定时，章间拟人随机间隔；遇到新书 5,000 字/5 章审核上限或安全验证会自动体面停手，绝不硬顶重试。'
      : '通过已登录的 Unzoo 浏览器驱动番茄作者后台。<b>只发番茄还没有的新章</b>（按全书章号去重，绝不重发）；重写过的旧章用「同步重写章」找番茄对应章覆盖。<b>定时发布</b>由番茄侧排程，建卷不可逆——默认不按卷、只追加发，零风险。';
  }
  if (bookLbl) bookLbl.textContent = isQd ? '起点作品（CBID，从你账号下自动读取）' : '番茄书籍（从你账号下自动读取）';
  if (intLbl) intLbl.textContent = isQd ? '拟人章间隔(秒，最少8)' : '章间隔(秒)';
  if ($('#pbPerDay')) $('#pbPerDay').placeholder = isQd ? '建议 2（最多 4）' : 'max=全发 / 或填数字如 5';
  if ($('#pbInterval')) $('#pbInterval').placeholder = isQd ? '12' : '3';
  document.querySelectorAll('#publishModal .pb-fanqie-only').forEach(el => el.classList.toggle('hidden', isQd));
  document.querySelectorAll('#publishModal .pb-qidian-only').forEach(el => el.classList.toggle('hidden', !isQd));
  const testBtn = $('#pbTest');
  if (testBtn) {
    testBtn.textContent = isQd ? '试发/存 1 章' : '试发 1 章';
    testBtn.title = isQd ? '只按所选模式处理 1 章（推荐先选「仅存草稿箱」或「定时发布」联调）' : '只发第一章做联调验证';
  }
}
function pbFill(book) {
  const pc = book.publish || {};
  const plat = pc.platform === 'qidian' ? 'qidian' : 'fanqie';
  const locked = (pc.publishedMax || 0) > 0 || (pc.lastPublishAt || 0) > 0;
  if ($('#pbPlatform')) {
    $('#pbPlatform').value = plat;
    $('#pbPlatform').disabled = locked;
    $('#pbPlatform').title = locked ? `本书已发布到${pbPlatformLabel(plat)}，按独家首发规则已锁定平台` : '选择本书的首发平台（发布后将锁定）';
  }
  $('#pbBookId').value = pc.bookId || '';
  if ($('#pbQidianMode')) $('#pbQidianMode').value = pc.qidianMode || 'schedule';
  if ($('#pbQidianSlots')) $('#pbQidianSlots').value = pc.scheduledTime || (plat === 'qidian' ? '12:00, 18:00' : '');
  $('#pbPerDay').value = pc.chaptersPerDay || (plat === 'qidian' ? '2' : 'max');
  $('#pbInterval').value = pc.intervalSeconds || (plat === 'qidian' ? 12 : 3);
  $('#pbDate').value = pc.scheduledStartDate || '';
  $('#pbTime').value = pc.scheduledTime || '';
  $('#pbMatchVol').checked = !!pc.matchVolumes;
  $('#pbSyncRw').checked = !!pc.syncRewrites;
  $('#pbSyncUnbased').checked = !!pc.syncUnbased;
  $('#pbRwLimit').value = Number.isFinite(Number(pc.rewriteSyncLimit)) ? Number(pc.rewriteSyncLimit) : 3;
  $('#pbAuto').checked = !!pc.autoPublish;
  $('#pbUseAI').checked = pc.useAI !== false;   // 默认勾「是」，只有明确设过 false 才不勾
  pbApplyPlatformUI();
}
function pbRenderProfiles(saved) {
  const sel = $('#pbProfile');
  const isQd = pbPlatform() === 'qidian';
  if (!PB_PROFILES.length) { sel.innerHTML = `<option value="">（未检测到 Unzoo 账号，请先开浏览器并登录${isQd ? '起点' : '番茄'}）</option>`; return; }
  sel.innerHTML = PB_PROFILES.map(p => {
    const qdList = Array.isArray(p.qidian) ? p.qidian : [];
    const fqList = Array.isArray(p.fanqie) ? p.fanqie : [];
    const tag = isQd
      ? (qdList.length ? `✓已开起点${qdList[0].cbid ? ' #' + qdList[0].cbid : ''}` : (p.running ? '○运行中·未开起点页' : '·未启动'))
      : (fqList.length ? `✓已开番茄${fqList[0].bookId ? ' #' + fqList[0].bookId : ''}` : (p.running ? '○运行中·未开番茄页' : '·未启动'));
    const selAttr = p.path === saved ? ' selected' : '';
    const label = p.dir && p.dir !== p.name ? `${p.name} · ${p.dir}` : p.name;
    return `<option value="${esc(p.path)}"${selAttr}>${esc(label)}（${tag}）</option>`;
  }).join('');
}
// 打开发布弹窗（btnPublish 和书卡「发布中」徽标共用）。传入的 book 会设为 CUR。
async function openPublish(book) {
  book = book || CUR; if (!book) return;
  CUR = book;
  $('#pbErr').textContent = '';
  clearModalResult('pb');   // 换书重开弹窗 → 结果区先清空，别把上一本的清单留在这儿
  $('#pbGo').disabled = true; $('#pbGo').textContent = '🔍 请先点「预览将发」';   // 发布前必须先预览
  const b = STATE.books.find(x => x.slug === book.slug) || book;
  pbFill(b);
  // 番茄建书要用的两处【每本书各不相同】的内容，必须跟着当前这本换掉，不能留上一本的：
  //   ①简介框在写作台里，从书架直接进发布时它还是上一本的 → 这里补刷；
  //   ②主角/配角框是"空框才填"，上一本的名字会粘着不换 → 先清空再按这本的圣经填。
  setSynopsisBox(b);
  if ($('#cbHero')) $('#cbHero').value = '';
  if ($('#cbHero2')) $('#cbHero2').value = '';
  if ($('#cbSignMode')) $('#cbSignMode').value = b.status === '已完本' ? '完本模式' : '连载模式';
  // 频道+主分类：按这本书存的（立项时 AI 推断，或作者改过的）渲染并预选，别留上一本的
  if ($('#cbCategory')) delete $('#cbCategory').dataset.want;
  renderCategorySelect(b);
  pbSyncStopBtn();   // 若这本正在发布，展示「停止发布」并接回进度
  $('#publishModal').classList.remove('hidden');
  // 从设定圣经自动带入主角名/配角名到「创建新书」的主角框（空框才填，不覆盖手改）
  (async () => {
    try {
      const forSlug = book.slug;   // 读圣经期间用户可能又换了书 → 回来时对不上就丢弃，别把别人的名字填进来
      const bf = await api('/api/book/read?book=' + encodeURIComponent(book.slug) + '&rel=' + encodeURIComponent('novel_bible.md'));
      if (!CUR || CUR.slug !== forSlug) return;
      const bible = bf.content || '';
      const cn = s => ((String(s || '').match(/[一-鿿]{2,6}/) || [])[0] || '');
      const heroM = bible.match(/##\s*主角[\s\S]{0,60}?\*\*\s*([一-鿿]{2,6})/) || bible.match(/##\s*主角[\s\S]{0,140}?姓名[：:]\s*([^。\n；;（(·]+)/) || bible.match(/(?:^|\n)[-\s]*主角[：:]\s*([^。\n，,；;（(]+)/);
      const roleM = bible.match(/长线人物[\s\S]{0,300}?[-*•]\s*\*\*\s*([一-鿿]{2,6})/) || bible.match(/##\s*关键(?:人物|配角)[\s\S]{0,400}?[|\-*•]\s*\*\*\s*([一-鿿]{2,6})/);
      const hero = cn(heroM && heroM[1]); const hero2 = cn(roleM && roleM[1]);
      if (hero && $('#cbHero') && !$('#cbHero').value.trim()) $('#cbHero').value = hero.slice(0, 5);
      if (hero2 && $('#cbHero2') && !$('#cbHero2').value.trim()) $('#cbHero2').value = hero2.slice(0, 5);
    } catch {}
  })();
  $('#pbProfile').innerHTML = '<option value="">（加载账号…）</option>';
  $('#pbBook').innerHTML = '<option value="">（选账号后自动加载…）</option>';
  try {
    const r = await api('/api/unzoo/profiles', 'POST', {});
    PB_PROFILES = r.profiles || [];
    pbRenderProfiles((b.publish || {}).profilePath || '');
    // 选好账号后，自动读取该账号的番茄书籍并匹配当前书
    if ($('#pbProfile').value) pbLoadBooks($('#pbProfile').value);
  } catch (e) { $('#pbErr').textContent = '取账号失败：' + e.message; PB_PROFILES = []; pbRenderProfiles(''); }

  // 打开弹窗就自动预览一次：发布按钮默认是灰的、必须先预览才亮，这个前置步骤很反直觉——
  // 作者实测就卡在这儿（「点了发布没反应」其实是按钮 disabled）。账号与书籍都配好了才自动跑，
  // 没配好就维持原样等用户手动点，避免无谓地驱动浏览器。
  try {
    const pc = (getBookBySlug(book.slug) || book).publish || {};
    if (pc.profilePath && pc.bookId && $('#pbPreview') && !$('#pbPreview').disabled) {
      $('#pbPreview').click();
    }
  } catch {}
}

// —— 番茄频道 / 主分类 ——
// 病根（2026-09-17）：这个下拉的选项是在 index.html 里【写死的一套男频子集】，
// 切到女频纹丝不动（里面还杵着「男频衍生」），点创建必然撞「标签弹窗里没找到主分类」；
// 而且它不从书里带任何东西，永远停在第一项「历史脑洞」——页面自己写着【主分类签约后不可改】。
// 现在：清单由引擎给（实抓自番茄创建页，男频 19/女频 21），随频道切换重渲染，
// 并按这本书立项时 AI 推断的结果预选。
let FQ_CATS = null;
async function fqCats() {
  if (FQ_CATS) return FQ_CATS;
  try { const r = await api('/api/fanqie/categories'); FQ_CATS = r.categories || {}; } catch { FQ_CATS = {}; }
  return FQ_CATS;
}
async function renderCategorySelect(book) {
  const chSel = $('#cbChannel'), catSel = $('#cbCategory');
  if (!chSel || !catSel) return;
  const cats = await fqCats();
  const saved = (book && book.category) || {};
  // 频道：书上存过就用书上的（只在打开弹窗那次定，之后听用户的）
  if (saved.channel && chSel.value !== saved.channel) chSel.value = saved.channel;
  const list = cats[chSel.value] || [];
  const want = catSel.dataset.want || saved.mainCategory || '';
  catSel.innerHTML = '';
  if (!list.length) { catSel.innerHTML = '<option value="">（清单取不到，请重启引擎）</option>'; return; }
  for (const name of list) {
    const o = document.createElement('option');
    o.value = name; o.textContent = name;
    if (name === want) o.selected = true;
    catSel.appendChild(o);
  }
  // 换频道后原分类不在新频道里 → 【不要静默改成第一项】，明确告诉作者要重挑
  if (want && !list.includes(want)) {
    const o = document.createElement('option');
    o.value = ''; o.textContent = `（原选「${want}」不属于${chSel.value}，请重挑）`;
    o.selected = true; catSel.insertBefore(o, catSel.firstChild);
  }
  const hint = $('#cbCatHint');
  if (hint) {
    hint.textContent = saved.mainCategory
      ? (saved.by === 'ai' ? `立项时 AI 建议：${saved.channel} · ${saved.mainCategory}${saved.reason ? '（' + saved.reason + '）' : ''}——不对就改，改完记在书上` : `上次选定：${saved.channel} · ${saved.mainCategory}`)
      : '这本书还没定分类。主分类签约后不可改，挑之前先想清楚。';
  }
}
$('#cbChannel')?.addEventListener('change', () => { const c = $('#cbCategory'); if (c) delete c.dataset.want; renderCategorySelect(getBookBySlug(CUR?.slug) || CUR); });
// 作者改了就记在书上，下次自动带入，AI 不再覆盖
$('#cbCategory')?.addEventListener('change', async () => {
  const cat = $('#cbCategory').value, ch = $('#cbChannel').value;
  if (!cat || !CUR) return;
  try {
    await api('/api/book/set-category', 'POST', { book: CUR.slug, channel: ch, mainCategory: cat });
    const b = getBookBySlug(CUR.slug); if (b) b.category = { channel: ch, mainCategory: cat, by: 'user' };
  } catch {}
});

// 取书架里最新的那份 book 记录（publish 配置可能刚被保存过）
function getBookBySlug(slug) { return (STATE.books || []).find(b => b.slug === slug) || null; }
$('#btnPublish').addEventListener('click', () => openPublish(CUR));
$('#pbPlatform')?.addEventListener('change', () => {
  const isQd = pbPlatform() === 'qidian';
  pbApplyPlatformUI();
  pbRenderProfiles($('#pbProfile').value);
  if (isQd) {
    if (!$('#pbPerDay').value || $('#pbPerDay').value === 'max') $('#pbPerDay').value = '2';
    if (!Number($('#pbInterval').value) || Number($('#pbInterval').value) < 8) $('#pbInterval').value = 12;
    if ($('#pbQidianSlots') && !$('#pbQidianSlots').value.trim()) $('#pbQidianSlots').value = '12:00, 18:00';
  }
  $('#pbGo').disabled = true; $('#pbGo').textContent = '🔍 请先点「预览将发」';
  if ($('#pbProfile').value) pbLoadBooks($('#pbProfile').value);
});
$('#pbProfile').addEventListener('change', () => pbLoadBooks($('#pbProfile').value));
$('#pbBook').addEventListener('change', () => { $('#pbBookId').value = $('#pbBook').value; });
// 🔄 强制重读当前平台账号作品（读取失败时用户能自助重试）
$('#pbBookReload').addEventListener('click', () => pbLoadBooks($('#pbProfile').value, true));

// 从所选账号读取对应平台（番茄 / 起点）全部书籍，填充下拉，并按 当前书名/已存bookId 自动选中
let PB_BOOKS = [];
const PB_BOOKS_CACHE = {};   // `${platform}:${profilePath}` -> books[]
async function pbLoadBooks(profilePath, force) {
  const sel = $('#pbBook');
  const reload = $('#pbBookReload');
  const plat = pbPlatform();
  const pname = plat === 'qidian' ? '起点' : '番茄';
  const endpoint = plat === 'qidian' ? '/api/qidian/books' : '/api/fanqie/books';
  const cacheKey = `${plat}:${profilePath}`;
  if (!profilePath) { sel.innerHTML = '<option value="">（请先选账号）</option>'; $('#pbBookId').value = ''; if (reload) reload.disabled = false; return; }
  if (!force && PB_BOOKS_CACHE[cacheKey]) { PB_BOOKS = PB_BOOKS_CACHE[cacheKey]; pbRenderBooks(); return; }
  sel.innerHTML = `<option value="">（读取${pname}作品中…）</option>`;
  if (reload) { reload.disabled = true; reload.textContent = '⏳'; }
  try {
    const r = await pbRace(api(endpoint, 'POST', { profilePath, book: CUR.slug }), 60000, `读取${pname}作品超时`);
    PB_BOOKS = (r.books || []).map(b => ({ ...b, id: b.id || b.cbid || '' }));
    if (r.ok && PB_BOOKS.length) PB_BOOKS_CACHE[cacheKey] = PB_BOOKS;
    if (!r.ok || !PB_BOOKS.length) {
      sel.innerHTML = `<option value="">（${r.error || `该账号下没读到${pname}作品`}，点右侧🔄重试）</option>`;
      $('#pbBookId').value = '';
      if (r.error) $('#pbErr').textContent = `读取${pname}作品：` + r.error;
      return;
    }
    pbRenderBooks();
  } catch (e) {
    sel.innerHTML = '<option value="">（读取失败，点右侧🔄重试）</option>';
    $('#pbErr').textContent = `读取${pname}作品失败：` + e.message;
  } finally {
    if (reload) { reload.disabled = false; reload.textContent = '🔄'; }
  }
}
// 客户端超时兜底：给可能卡住的网络调用套 60s 上限，避免按钮/下拉永久停在"读取中…"
function pbRace(promise, ms, msg) {
  let t;
  const timeout = new Promise((_, rej) => { t = setTimeout(() => rej(new Error(msg || '请求超时')), ms); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
}
// 渲染作品下拉并自动选中（优先已存 bookId/CBID，其次书名完全一致）
function pbRenderBooks() {
  const sel = $('#pbBook');
  const plat = pbPlatform();
  const pname = plat === 'qidian' ? '起点' : '番茄';
  const saved = (CUR.publish || {}).bookId || '';
  const norm = s => String(s || '').replace(/[\s：:，,。.、！!？?]/g, '');
  const myTitle = norm(CUR.title);
  const pick = PB_BOOKS.find(b => b.id === saved)
    || PB_BOOKS.find(b => norm(b.title) === myTitle);
  const opts = PB_BOOKS.map(b => {
    const extra = b.status ? ` · ${b.status}` : '';
    return `<option value="${esc(b.id)}"${pick && b.id === pick.id ? ' selected' : ''}>${esc(b.title || '(无名)')} · #${esc(b.id)}${esc(extra)}</option>`;
  }).join('');
  sel.innerHTML = (pick ? '' : `<option value="" selected>— 未找到同名书《${esc(CUR.title)}》，请手动选 —</option>`) + opts;
  $('#pbBookId').value = pick ? pick.id : '';
  if (pick) $('#pbErr').textContent = '';
  else $('#pbErr').textContent = `⚠️ ${pname}里没有同名书《${CUR.title}》。请手动选对作品${plat === 'fanqie' ? '，或用下方「在番茄创建新作品」新建' : '，或先在起点作家专区建书后再点🔄刷新'}。`;
}
function pbCfg() {
  const plat = pbPlatform();
  const isQd = plat === 'qidian';
  return {
    platform: plat,
    profilePath: $('#pbProfile').value,
    bookId: $('#pbBookId').value.trim(),
    bookName: CUR.title,
    qidianMode: isQd ? ($('#pbQidianMode')?.value || 'schedule') : undefined,
    chaptersPerDay: $('#pbPerDay').value.trim() || (isQd ? '2' : 'max'),
    intervalSeconds: isQd ? Math.max(8, Number($('#pbInterval').value) || 12) : (Number($('#pbInterval').value) || 3),
    scheduledStartDate: $('#pbDate').value.trim(),
    scheduledTime: isQd ? ($('#pbQidianSlots')?.value || '').trim() : $('#pbTime').value.trim(),
    matchVolumes: isQd ? false : $('#pbMatchVol').checked,
    syncRewrites: isQd ? false : $('#pbSyncRw').checked,
    syncUnbased: isQd ? false : $('#pbSyncUnbased').checked,
    rewriteSyncLimit: Math.max(0, Number($('#pbRwLimit').value) || 3),
    autoPublish: $('#pbAuto').checked,
    useAI: $('#pbUseAI').checked,
  };
}
async function pbSave() {
  const cfg = pbCfg();
  const pname = pbPlatform() === 'qidian' ? '起点作品' : '番茄书籍';
  if (!cfg.profilePath) { $('#pbErr').textContent = '请选择 Unzoo 账号'; return false; }
  if (!cfg.bookId) { $('#pbErr').textContent = `请从「${pname}」下拉选择对应的书`; return false; }
  await api('/api/book/publish-config', 'POST', { book: CUR.slug, publish: cfg });
  const b = STATE.books.find(x => x.slug === CUR.slug); if (b) b.publish = { ...(b.publish || {}), ...cfg };
  CUR.publish = { ...(CUR.publish || {}), ...cfg };
  return true;
}
$('#pbSaveCfg').addEventListener('click', async () => {
  $('#pbErr').textContent = '';
  try { if (await pbSave()) toast(`${pbPlatformLabel()}发布配置已保存`); } catch (e) { $('#pbErr').textContent = e.message; }
});
// —— 番茄「短故事（短篇）」一键合成存草稿 / 直接发布 ——
async function runShortStoryPublish(draftOnly) {
  if (!CUR) return;
  const hint = $('#pbShortHint');
  const profilePath = $('#pbProfile').value;
  if (!profilePath) {
    if (hint) { hint.textContent = '⚠️ 请先在上方选择 Unzoo 账号'; hint.style.color = '#e57'; }
    return;
  }
  if (!draftOnly && !confirm(`确定要将《${CUR.title}》全部章节一键合成并【直接提交番茄短故事审核】吗？\n（提示：建议先点左侧「存草稿」在浏览器核对无误后再提交）`)) {
    return;
  }
  const trialRatio = parseFloat($('#pbShortTrial')?.value || '0.3') || 0.3;
  const itemId = ($('#pbShortItemId')?.value || (CUR.publish || {}).shortItemId || '').trim();
  const rawCats = ($('#pbShortCats')?.value || '').trim();
  const categories = rawCats ? rawCats.split(/[,，、\s]+/).map(s => s.trim()).filter(Boolean) : [];
  const useAI = $('#pbUseAI') ? $('#pbUseAI').checked : true;

  // 先把 profilePath / useAI 保存进书的 publish 配置
  await api('/api/book/publish-config', 'POST', {
    book: CUR.slug,
    publish: { ...(CUR.publish || {}), profilePath, useAI, trialRatio, ...(itemId ? { shortItemId: itemId } : {}) },
  });
  if (hint) {
    hint.style.color = '';
    hint.textContent = `⏳ 正在浏览器中打开番茄「短故事」编辑器并合成全书章节（${draftOnly ? '存草稿模式' : '直接提交模式'}），请查看实时日志…`;
  }
  try {
    const r = await api('/api/book/publish-short', 'POST', {
      book: CUR.slug,
      draftOnly,
      trialRatio,
      categories,
      itemId,
    });
    if (r.ok) {
      toast(draftOnly ? '已启动番茄短故事合成存草稿' : '已启动番茄短故事合成发布');
      if (hint) hint.textContent = `✅ 已启动（自动匹配分类：${(r.categories || []).join('、')}），请查看下方日志或浏览器窗口。`;
    }
  } catch (e) {
    if (hint) { hint.textContent = '❌ 失败：' + e.message; hint.style.color = '#e57'; }
  }
}
$('#pbShortDraftBtn')?.addEventListener('click', () => runShortStoryPublish(true));
$('#pbShortPubBtn')?.addEventListener('click', () => runShortStoryPublish(false));
// —— 在番茄创建新作品（全自动：填表→立即创建→回填 bookId）——
let cbPoll = null;
$('#cbCreate')?.addEventListener('click', async () => {
  if (!CUR) return;
  const hint = $('#cbHint'); hint.style.color = '';
  const profilePath = $('#pbProfile').value;
  let synopsis = synopsisFor(CUR.slug);   // 只认属于这本书的简介，绝不拿框里可能残留的上一本
  const channel = $('#cbChannel').value;
  const mainCategory = $('#cbCategory').value;
  const signMode = $('#cbSignMode') ? $('#cbSignMode').value : '连载模式';
  const hero = $('#cbHero').value.trim();
  const hero2 = $('#cbHero2').value.trim();
  if (!profilePath) { hint.textContent = '⚠️ 请先在上方选 Unzoo 账号'; hint.style.color = '#e57'; return; }
  // 换频道后原分类不属于新频道时，下拉会停在那条空的提示项——这里必须拦住。
  // 主分类签约后不可改，宁可让作者多点一下，也不能带着空/错的分类去建书。
  if (!mainCategory) { hint.textContent = '⚠️ 请先挑主分类（签约后不可改，挑之前想清楚）'; hint.style.color = '#e57'; return; }
  const btn = $('#cbCreate'); const old = btn.textContent;
  if (synopsis.length < 50) {
    if (!confirm(`本书作品简介不足 50 字（当前 ${synopsis.length} 字，番茄要求 50–500 字）。\n\n要先据设定圣经【自动生成简介】再继续创建作品吗？`)) {
      hint.textContent = `⚠️ 简介只有 ${synopsis.length} 字，番茄要求 50–500 字。请先在「作品简介」写好（可点生成）`; hint.style.color = '#e57'; return;
    }
    btn.disabled = true; btn.textContent = '✍️ 生成简介中…';
    hint.textContent = '⏳ 正在自动生成作品简介…';
    try {
      const slug = CUR.slug;
      const r = await api('/api/book/synopsis', 'POST', { book: slug });
      synopsis = (r.synopsis || '').trim();
      const b = STATE.books.find(x => x.slug === slug); if (b) b.synopsis = synopsis;
      if (CUR.slug === slug) { CUR.synopsis = synopsis; setSynopsisBox({ slug, synopsis }); }
    } catch (e) {
      btn.disabled = false; btn.textContent = old;
      hint.textContent = '❌ 自动生成简介失败：' + e.message; hint.style.color = '#e57'; return;
    }
    btn.disabled = false; btn.textContent = old;
    if (synopsis.length < 50) { hint.textContent = `⚠️ 生成的简介仅 ${synopsis.length} 字，请先在写作台「作品简介」补充到 50 字以上`; hint.style.color = '#e57'; return; }
  }
  if (!confirm(`将在你番茄账号真实创建一本新书：\n《${CUR.title}》· ${channel} · ${mainCategory} · ${signMode}\n简介 ${synopsis.length} 字${hero ? ' · 主角 ' + hero : ''}\n\n创建不可逆，确定？`)) return;
  btn.disabled = true; btn.textContent = '📕 创建中…';
  hint.style.color = ''; hint.textContent = '⏳ 正在番茄创建作品…（约 30 秒，勿动那个浏览器）';
  try {
    await api('/api/fanqie/create-book', 'POST', { book: CUR.slug, profilePath, title: CUR.title, synopsis, channel, mainCategory, signMode, hero, hero2, autoSubmit: true });
    if (cbPoll) clearInterval(cbPoll);
    cbPoll = setInterval(async () => {
      try {
        const s = await api('/api/fanqie/create-book-status', 'POST', { book: CUR.slug });
        if (s.msg) hint.textContent = '⏳ ' + s.msg;
        if (s.status === 'done') {
          clearInterval(cbPoll); cbPoll = null; btn.disabled = false; btn.textContent = old;
          if (s.bookId) {
            $('#pbBookId').value = s.bookId;
            $('#pbProfile').value = profilePath;
            hint.style.color = '#3a7'; hint.innerHTML = `✅ 已创建，bookId=<b>${esc(s.bookId)}</b>，已回填发布配置。可直接「预览将发」。`;
            toast('✅ 番茄已创建《' + CUR.title + '》#' + s.bookId);
            try { await pbLoadBooks(profilePath, true); $('#pbBook').value = s.bookId; $('#pbBookId').value = s.bookId; } catch {}
          } else if (s.semiManual) {
            hint.style.color = '#c90'; hint.innerHTML = '⚠️ ' + esc(s.msg || '').replace(/\n/g, '<br>');
            toast('已在番茄填好创建表单，请去浏览器点「立即创建」');
          }
        } else if (s.status === 'error') {
          clearInterval(cbPoll); cbPoll = null; btn.disabled = false; btn.textContent = old;
          hint.style.color = '#e57'; hint.textContent = '❌ 创建失败：' + (s.error || '未知');
        }
      } catch {}
    }, 3500);
  } catch (e) { hint.style.color = '#e57'; hint.textContent = '❌ ' + e.message; btn.disabled = false; btn.textContent = old; }
});
// —— 番茄卷管理：读取现有卷 + 逐卷改名（番茄序号"第N卷："自动加，只改副标题）——
function pbRenderVols(r) {
  const box = $('#pbVolList');
  if (!r || !r.ok) { box.innerHTML = `<div class="modal-err">读取番茄卷失败：${esc((r && r.error) || '未知')}</div>`; return; }
  const vols = r.volumes || [];
  if (!vols.length) { box.innerHTML = '<p class="modal-hint">该书番茄上暂无分卷（或为单卷书）。</p>'; return; }
  box.innerHTML = vols.map(name => {
    const sub = name.includes('：') ? name.split('：').slice(1).join('：') : '';
    const num = cnVolNum(name);
    return `<div class="pb-vol-row" data-old="${esc(name)}" data-num="${num || ''}">
      <span class="pb-vol-cur" title="${esc(name)}">${esc(name)}</span>
      <input class="pb-vol-input" maxlength="16" value="${esc(sub)}" placeholder="新副标题(≤16)">
      <button class="btn pb-vol-gen" title="AI 从该卷正文/大纲起个卷名，填进左边输入框${num ? '' : '（这卷读不出卷号）'}"${num ? '' : ' disabled'}>✨生成</button>
      <button class="btn pb-vol-rename">改名</button>
    </div>`;
  }).join('');
}
$('#pbVolLoad').addEventListener('click', async () => {
  const btn = $('#pbVolLoad'); const old = btn.textContent; btn.disabled = true; btn.textContent = '读取中…';
  $('#pbErr').textContent = ''; $('#pbVolList').innerHTML = '';
  try {
    if (!await pbSave()) return;
    const r = await api('/api/fanqie/volumes', 'POST', { book: CUR.slug });
    pbRenderVols(r);
  } catch (e) { $('#pbErr').textContent = '读取番茄卷失败：' + e.message; }
  finally { btn.disabled = false; btn.textContent = old; }
});
// 番茄卷名"第十三卷：xxx"/"第1卷" → 卷号（中文/阿拉伯）
function cnVolNum(name) {
  const m = String(name).match(/第\s*([0-9]+|[一二三四五六七八九十两]+)\s*卷/);
  if (!m) return 0;
  const s = m[1];
  if (/^[0-9]+$/.test(s)) return parseInt(s, 10);
  const d = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s.includes('十')) { const [a, b] = s.split('十'); return (a === '' ? 1 : d[a] || 0) * 10 + (b === '' ? 0 : d[b] || 0); }
  return d[s] || 0;
}
$('#pbVolList').addEventListener('click', async (ev) => {
  // ✨生成：AI 为该卷起卷名（写回 bible）并填进输入框，让用户核对后再点「改名」推番茄
  const genBtn = ev.target.closest('.pb-vol-gen');
  if (genBtn) {
    const row = genBtn.closest('.pb-vol-row'); const num = parseInt(row.getAttribute('data-num'), 10);
    if (!num) { $('#pbErr').textContent = '这卷读不出卷号，无法生成'; return; }
    genBtn.disabled = true; const og = genBtn.textContent; genBtn.textContent = '生成中…'; $('#pbErr').textContent = '';
    try {
      const r = await api('/api/book/gen-vol-name', 'POST', { book: CUR.slug, num, force: true });
      if (r.ok && r.name) { row.querySelector('.pb-vol-input').value = r.name; toast(`第${num}卷卷名：${r.name}（已写入 bible，点「改名」推番茄）`); }
      else $('#pbErr').textContent = '生成卷名失败：' + (r.error || '未知');
    } catch (e) { $('#pbErr').textContent = '生成卷名失败：' + e.message; }
    finally { genBtn.disabled = false; genBtn.textContent = og; }
    return;
  }
  const btn = ev.target.closest('.pb-vol-rename'); if (!btn) return;
  const row = btn.closest('.pb-vol-row'); const oldName = row.getAttribute('data-old');
  const sub = row.querySelector('.pb-vol-input').value.trim();
  if (!sub) { $('#pbErr').textContent = '新副标题不能为空'; return; }
  const prefix = oldName.includes('：') ? oldName.split('：')[0] : oldName;
  if (!confirm(`把「${oldName}」改名为「${prefix}：${sub}」？\n改动番茄真实账号（可再次改名，但卷不可删）。`)) return;
  btn.disabled = true; const old = btn.textContent; btn.textContent = '改名中…'; $('#pbErr').textContent = '';
  try {
    const r = await api('/api/fanqie/rename-volume', 'POST', { book: CUR.slug, oldName, newName: sub });
    if (r.ok) {
      toast('已改卷名 → ' + prefix + '：' + sub);
      const nn = prefix + '：' + sub;
      row.querySelector('.pb-vol-cur').textContent = nn; row.querySelector('.pb-vol-cur').title = nn;
      row.setAttribute('data-old', nn);
    } else { $('#pbErr').textContent = '改名失败：' + (r.error || '未知'); }
  } catch (e) { $('#pbErr').textContent = '改名失败：' + e.message; }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#pbPreview').addEventListener('click', async () => {
  $('#pbErr').textContent = ''; $('#pbGo').disabled = true; $('#pbGo').textContent = '🔍 请先点「预览将发」';
  const btn = $('#pbPreview'); const old = btn.textContent; btn.disabled = true;
  // 读番茄要 30–60s（多卷书更久）。原来只显示一个静止的「读取番茄中…」，用户以为卡死了就去点别的。
  // 这里跑秒 + 提示预期耗时，让等待可见。
  let t0 = Date.now(), tick = null;
  const pname = pbPlatform() === 'qidian' ? '起点' : '番茄';
  const paint = () => { btn.textContent = `读取${pname}中… ${Math.round((Date.now() - t0) / 1000)}s`; };
  paint(); tick = setInterval(paint, 1000);
  const stopTick = () => { if (tick) { clearInterval(tick); tick = null; } };
  try {
    if (!await pbSave()) return;
    const r = await pbRace(api('/api/book/publish-preview', 'POST', { book: CUR.slug }), 150000, `预览${pname}超时（请重试或检查网络/登录）`);
    PB_PREVIEW = { slug: CUR.slug, data: r };
    let txt = '';
    if (r.blocked) {
      txt = r.orderBlocked
        ? `⛔ 章节顺序校验未通过，已阻止发布：\n${r.reason}\n\n请先补齐缺失章节、清理重号或修正分卷顺序后，再重新预览并按顺序发布。`
        : `⛔ 无法确认${pname}当前章号，已阻止发布：\n${r.reason}\n\n请确认该 Unzoo 账号的浏览器能正常打开${pname}章节管理页（检查代理/网络/登录），再重新预览。`;
      showModalResultText('pb', txt);
      $('#pbGo').disabled = true; $('#pbGo').textContent = r.orderBlocked ? '⛔ 顺序校验未通过' : '📤 发布全部新章 ▶';
      return;
    }
    if (r.platform === 'qidian') {
      const mode = r.mode || 'schedule';
      const modeName = mode === 'schedule' ? '定时发布（错峰防风控）' : (mode === 'draft' ? '仅存草稿箱' : '立即发布（限1章）');
      const lines = [
        `📘 起点当前状态：已发布 ${r.publishedCount || 0} 章（至第 ${r.maxPublished || 0} 章），已定时 ${r.scheduledCount || 0} 章，草稿箱 ${r.draftCount || 0} 章。`,
        `📚 本地已写到第 ${r.localMax || 0} 章，起点线上水位（已发+已定时）第 ${r.onlineMax || 0} 章。`,
      ];
      if (Array.isArray(r.scheduledList) && r.scheduledList.length) {
        lines.push('⏰ 起点已定时队列：\n' + r.scheduledList.map(s => `  · ${s.title} → ${String(s.publishtime || '').slice(0, 16)}`).join('\n'));
      }
      if (Array.isArray(r.draftList) && r.draftList.length) {
        lines.push('📝 起点草稿箱（排期时自动复用，不重复新建）：\n' + r.draftList.map(d => `  · ${d.title}（${d.words} 起点字）`).join('\n'));
      }
      if (r.reviewCapRisk) {
        lines.push(`⚠️ 新书审核提醒：当前已发+已定时累计约 ${r.totalSubmittedWords} 字（≥5,000字），若新书尚未通过起点首次审核，继续定时会被后台拦下；可先选「仅存草稿箱」存稿，等过审后再一键排期。`);
      }
      if (r.newCount > 0) {
        lines.push(`\n🎯 本次待处理（${modeName}）：共 ${r.newCount} 章（第 ${r.from}–${r.to} 章）`);
        if (mode === 'schedule' && Array.isArray(r.schedulePlan) && r.schedulePlan.length) {
          lines.push('📅 拟定定时排期表：\n' + r.schedulePlan.map(s => `  · ${s.title} → ${s.at}`).join('\n') + (r.newCount > r.schedulePlan.length ? '\n  …' : ''));
        } else {
          lines.push((r.titles || []).map(t => '  · ' + t).join('\n') + (r.newCount > (r.titles || []).length ? '\n  …' : ''));
        }
        $('#pbGo').disabled = false;
        $('#pbGo').textContent = mode === 'schedule'
          ? `⏰ 定时排期 ${r.newCount} 章 ▶`
          : (mode === 'draft' ? `💾 存 ${r.newCount} 章到草稿箱 ▶` : '🚀 立即发布 1 章 ▶');
      } else {
        lines.push('\n✅ 起点与本地已同步，暂无待发新章。');
        $('#pbGo').disabled = true;
        $('#pbGo').textContent = '📤 暂无新章可发';
      }
      showModalResultText('pb', lines.join('\n'));
      return;
    }
    let rw = '';
    if (r.rewrittenCount > 0) {
      const rwNums = r.rewrittenNums || [];
      rw = `\n⟳ 检测到 ${r.rewrittenCount} 个重写章（第 ${rwNums.slice(0, 8).join('、')}${rwNums.length > 8 ? '…' : ''} 章）` +
        (r.syncRewrites ? '，发布时将 edit 覆盖同步。' : '，未开「同步重写章」，本次不动它们。');
    }
    // 未记账章：番茄已有这个章号、但本工具没发过它。不摆出来的话，这批章既不算新章也不算重写章，
    // 界面只会显示"无新章可发"，作者根本不知道自己的正文永远同步不上去（《重生美利坚》就是这么卡死的）。
    if (r.unbasedCount > 0) {
      const ubNums = r.unbasedNums || [];
      rw += `\n🧩 有 ${r.unbasedCount} 章番茄已有该章号、但本工具没发过（第 ${ubNums.slice(0, 8).join('、')}${ubNums.length > 8 ? '…' : ''} 章）——无法判断线上是不是这一版` +
        (r.syncUnbased ? '，发布时将用本地正文 edit 覆盖。' : '，未开「补发未记账章」：这批章既不算新章、也不算重写章，本次不动，也永远发不上去。');
    }
    if (pbEditCountOf(r) > pbRwLimitOf(r)) {
      rw += `\n⚠️ 本次要覆盖 ${pbEditCountOf(r)} 章，超过「覆盖确认阈值」(${pbRwLimitOf(r)} 章)：点发布会先弹一次确认，确认后才覆盖线上。`;
    }
    // 多卷映射预览
    let vol = '';
    if (r.matchVolumes && r.volumes) {
      const V = r.volumes;
      if (V.error) vol = `\n⚠️ 按卷发布：读取番茄卷失败（${V.error}）`;
      else if (V.single) vol = `\n📚 按卷发布：番茄是单卷书，将忽略分卷直接追加`;
      else {
        vol = `\n📚 按卷发布：${Object.entries(V.map || {}).map(([k, v]) => `${k}→${v}`).join('，') || '(本批无已存在卷映射)'}`;
        if (V.willCreate && V.willCreate.length) vol += `\n🆕 番茄缺卷，将自动新建：${V.willCreate.join('、')}（卷名可后续在番茄改；卷建后删不掉，只建恰好缺的）`;
      }
    }
    // 排期起始日（自动接续番茄已排期）
    let sched = '';
    if (r.scheduled) sched = `\n📅 排期起始日：${r.scheduleStart}（${r.scheduleReason}）`;
    else if (r.fanqieLatestDate) sched = `\n📅 立即发布（番茄最新章 ${r.fanqieLatestDate}，无未来排期）`;
    // 按卷发布仅在【读取卷失败】时禁止发布；缺卷会自动新建，不再禁用
    const volBlocked = r.matchVolumes && r.volumes && r.volumes.error;
    if (r.newCount > 0) {
      txt = `番茄已发到第 ${r.fanqieMax} 章${r.approx ? '(近似)' : ''}，本地已写到第 ${r.localMax} 章。\n将发布 ${r.newCount} 个新章：第 ${r.from}–${r.to} 章\n` + (r.titles || []).map(t => '  · ' + t).join('\n') + (r.newCount > 5 ? '\n  …' : '') + rw + vol + sched;
      $('#pbGo').disabled = !!volBlocked; $('#pbGo').textContent = volBlocked ? '⛔ 番茄卷读取失败，重试预览' : `📤 发布全部 ${r.newCount} 个新章 ▶`;
    } else {
      txt = `番茄已发到第 ${r.fanqieMax} 章${r.approx ? '(近似)' : ''}，本地第 ${r.localMax} 章 —— 无新章可发。` + rw + vol + sched;
      // 没有新章、但有要 edit 覆盖的章（重写章 / 未记账章，各自的开关已开）：也允许发布
      const nEdit = pbEditCountOf(r);
      $('#pbGo').disabled = !nEdit;
      $('#pbGo').textContent = nEdit ? `📤 edit 覆盖 ${nEdit} 章 ▶` : '📤 发布全部新章 ▶';
    }
    // 预览结论留在结果区：弹窗不关，作者对着这张清单再决定试发/发布
    showModalResultText('pb', txt);
  } catch (e) {
    $('#pbErr').textContent = '预览失败：' + e.message;
    showModalResultText('pb', '⛔ 预览失败：' + e.message);
  }
  finally { stopTick(); btn.disabled = false; btn.textContent = old; }
});
let PB_PREVIEW = null;     // 最近一次「预览将发」的结果 {slug,data}：发布时据此决定要不要覆盖确认
let PB_STREAM = null;      // 发布进度的 SSE（弹窗内实时滚日志）
let PB_STREAM_SLUG = null; // 当前 SSE 属于哪本书（用于弹窗重开时判断是否已挂着）
function pbCloseStream() { if (PB_STREAM) { try { PB_STREAM.close(); } catch {} PB_STREAM = null; PB_STREAM_SLUG = null; } }
// 发布进入/结束时切换「停止发布」「发布中」等按钮态；发布中禁用发布类按钮，露出停止按钮。
function pbSetPublishingUI(on) {
  const pname = pbPlatform() === 'qidian' ? '起点' : '番茄';
  // 发布也登进统一任务条：跑起来之后作者不用再去弹窗里找「停止发布」
  if (on) taskStart({ kind: 'publish', label: `发布到${pname}` + (CUR && CUR.title ? ' ·《' + CUR.title + '》' : ''), onStop: pbStopPublish, meta: CUR && CUR.slug });
  else taskEnd('publish');
  const stop = $('#pbStop');
  if (stop) { stop.style.display = on ? '' : 'none'; stop.disabled = !on; stop.textContent = '⏹ 停止发布'; }
  $('#pbTest').disabled = !!on; $('#pbPreview').disabled = !!on;
  // 重发修正也驱动同一个浏览器，发布中必须一起锁掉，否则两个流程会互相抢页面
  const rpT = $('#pbRpTest'), rpG = $('#pbRpGo');
  if (rpT) rpT.disabled = !!on; if (rpG) rpG.disabled = !!on;
  // 发布中禁用发布并显示"发布中…"；结束后仍保持禁用（需重新预览确认最新章号，避免重发）。
  $('#pbGo').disabled = true;
  $('#pbGo').textContent = on ? '📤 发布中…' : '🔍 请先点「预览将发」';
}
// 弹窗打开时按该书的发布状态同步 UI，并在正在发布时接回 SSE 进度。
function pbSyncStopBtn() {
  if (!CUR) return;
  if (PUBLISHING.has(CUR.slug)) {
    pbSetPublishingUI(true);
    // 若 SSE 没挂在这本书上（如关弹窗后重开），重新接回进度
    if (PB_STREAM_SLUG !== CUR.slug) pbAttachStream(CUR.slug, '⏳ 发布进行中，接回进度：\n');
  } else {
    pbSetPublishingUI(false);
  }
}
// 标记发布结束/停止：清客户端状态、复位 UI、刷新书架去掉徽标。
function pbMarkDone(slug) {
  PUBLISHING.delete(slug);
  pbCloseStream();
  if (CUR && CUR.slug === slug) pbSetPublishingUI(false);
  // 发布中换了书（CUR 已经不是它了）→ 上面那行不会走，任务条会一直挂着；按 slug 对上就收掉
  else if (TASK.kind === 'publish' && TASK.meta === slug) taskEnd('publish');
  renderShelf();
}
// 挂 SSE：把番茄发布日志滚进结果区 #pbResult，命中结束词时收尾。
// （原先同时还往 #pbPreviewOut 写一份，两个框都显示 → 同样的日志出现两遍。已退役那个框。）
function pbAttachStream(slug, header) {
  if (header) showModalResultText('pb', header);   // 结果区同步一份：跑完弹窗不关，进度和结论都留着
  pbCloseStream();
  PB_STREAM_SLUG = slug;
  PB_STREAM = new EventSource(`${API}/api/stream?book=${encodeURIComponent(slug)}`);
  PB_STREAM.addEventListener('log', ev => {
    let e; try { e = JSON.parse(ev.data); } catch { return; }
    if (e.source !== 'fanqie' && e.source !== 'qidian') return;
    const tag = e.level === 'error' ? '✖' : e.level === 'act' ? '▶' : '·';
    appendModalResultText('pb', `${tag} ${e.msg}\n`);
    if (TASK.kind === 'publish') taskProgress({ text: e.msg });
    // 发布收尾/停止/异常 → 清状态、复位按钮
    if (/发布结束|重发结束|全部完成|已暂停|已中止|已停止|无新章|发布异常/.test(e.msg)) {
      const pname = e.source === 'qidian' ? '起点' : '番茄';
      appendModalResultText('pb', `\n——（已结束，弹窗不自动关；结果留在这儿。${pname}后台稍后刷新可见）——\n`);
      pbMarkDone(slug);
    }
  });
  PB_STREAM.onerror = () => {};
}
// 覆盖阈值以【预览回传的那个数】为准——服务端拿它拦，UI 就得拿同一个数判断要不要先问一句。
function pbRwLimitOf(pv) {
  const n = Number(pv && pv.rewriteSyncLimit);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}
// 本次会 edit 覆盖多少章线上内容 = 重写章(开了同步才算) + 未记账章(开了补发才算)。
// 服务端把这两批合成一个 editCh 拿阈值拦，UI 必须按同一个口径算，否则又会出现"看着能发、点了被拦"。
function pbEditCountOf(pv) {
  if (!pv) return 0;
  return (pv.syncRewrites ? (pv.rewrittenCount || 0) : 0) + (pv.syncUnbased ? (pv.unbasedCount || 0) : 0);
}
// 本次要覆盖的章号清单（同上口径），给二次确认弹窗摆出来。
function pbEditNumsOf(pv) {
  if (!pv) return [];
  const a = pv.syncRewrites ? (pv.rewrittenNums || []) : [];
  const b = pv.syncUnbased ? (pv.unbasedNums || []) : [];
  return [...a, ...b].sort((x, y) => x - y);
}
async function pbPublish(limit) {
  $('#pbErr').textContent = '';
  const plat = pbPlatform();
  const isQd = plat === 'qidian';
  const qdMode = isQd ? ($('#pbQidianMode')?.value || 'schedule') : '';
  const qdModeName = qdMode === 'draft' ? '存入草稿箱（可逆）' : (qdMode === 'publish' ? '立即发布（单次最多1章）' : '定时发布（错峰排期）');
  const warn = isQd
    ? (limit ? `【起点联调】按「${qdModeName}」处理 1 章到起点《${CUR.title}》，确认？` : `按「${qdModeName}」处理待发章节到起点《${CUR.title}》，确认配置无误？`)
    : (limit ? `【联调】只发第一个新章到番茄真实账号《${CUR.title}》，确认？` : `把全部新章发布到番茄真实账号《${CUR.title}》。建卷不可逆、发错改不了，确认配置无误？`);
  if (!confirm(warn)) return;
  let confirmRewrites = false;
  const pv = PB_PREVIEW && PB_PREVIEW.slug === CUR.slug ? PB_PREVIEW.data : null;
  if (!isQd && !limit && pv && pbEditCountOf(pv) > pbRwLimitOf(pv)) {
    const nums = pbEditNumsOf(pv);
    const shown = nums.slice(0, 40).join('、') + (nums.length > 40 ? ` …（共 ${nums.length} 章）` : '');
    const okRw = confirm(`⚠️ 不可逆：本次会用本地正文【覆盖番茄线上已发布的 ${nums.length} 章】，读者已经看过的内容会被改掉。\n\n涉及章号：第 ${shown} 章\n\n确认覆盖？（取消 → 可先关掉「同步重写章」/「补发未记账章」，只发新章）`);
    if (!okRw) return;
    confirmRewrites = true;
  }
  const slug = CUR.slug;
  try {
    if (!await pbSave()) return;
    const payload = isQd
      ? { book: slug, limit: limit || 0, mode: qdMode, draft: qdMode === 'draft' }
      : { book: slug, limit: limit || 0, confirmRewrites };
    await api('/api/book/publish', 'POST', payload);
    PUBLISHING.add(slug); renderShelf();
    pbSetPublishingUI(true);
    const pname = isQd ? '起点' : '番茄';
    if (TASK.kind === 'publish') taskProgress({ label: (limit ? `试发 1 章到${pname}` : `发布到${pname}`) + (CUR && CUR.title ? ' ·《' + CUR.title + '》' : '') });
    pbAttachStream(slug, limit ? `🧪 已开始${pname}试发 1 章，进度：\n` : `⏳ 已开始${pname}发布，进度：\n`);
    toast(limit ? '已开始试发 1 章，进度见下方' : '已开始发布，进度见下方');
  } catch (e) {
    // 启动失败：清状态、恢复所有按钮，绝不卡死
    PUBLISHING.delete(slug); renderShelf();
    pbSetPublishingUI(false);
    $('#pbErr').textContent = '发布失败：' + e.message;
    showModalResultText('pb', '⛔ 发布失败：' + e.message);
  }
}
// 🩹 重发修正：用本地正文 edit 覆盖番茄第 from–to 章。后端 /api/book/republish 早就有，
// 以前只有 API、界面没入口——于是"番茄已有但对不上的章"在 UI 里彻底没救。limit=1 只改第一章试手。
async function pbRepublish(limit) {
  if (!CUR) return;
  $('#pbErr').textContent = '';
  const from = Number($('#pbRpFrom').value) || 0, to = Number($('#pbRpTo').value) || 0;
  if (!(from >= 1) || !(to >= from)) { $('#pbErr').textContent = '重发修正：请填合法的起止章号（起始 ≥1、结束 ≥ 起始）'; return; }
  const range = limit ? `第 ${from} 章（只改这1章试手）` : `第 ${from}–${to} 章（共 ${to - from + 1} 章）`;
  if (!confirm(`⚠️ 不可逆：用本地正文【覆盖】番茄《${CUR.title}》的 ${range}，读者已经看过的内容会被改掉，章名也会换成本地的。\n\n确认覆盖？`)) return;
  const slug = CUR.slug;
  try {
    if (!await pbSave()) return;
    await api('/api/book/republish', 'POST', { book: slug, from, to, limit: limit || 0 });
    PUBLISHING.add(slug); renderShelf();
    pbSetPublishingUI(true);
    if (TASK.kind === 'publish') taskProgress({ label: (limit ? '试改第 ' + from + ' 章' : `重发修正 第 ${from}–${to} 章`) + (CUR && CUR.title ? ' ·《' + CUR.title + '》' : '') });
    pbAttachStream(slug, limit ? `🧪 只改第 ${from} 章试手，进度：\n` : `⏳ 已开始重发修正 第 ${from}–${to} 章，进度：\n`);
    toast(limit ? '已开始试改 1 章，进度见下方' : '已开始覆盖，进度见下方');
  } catch (e) {
    PUBLISHING.delete(slug); renderShelf();
    pbSetPublishingUI(false);
    $('#pbErr').textContent = '重发修正失败：' + e.message;
    showModalResultText('pb', '⛔ 重发修正失败：' + e.message);
  }
}
$('#pbRpTest')?.addEventListener('click', () => pbRepublish(1));
$('#pbRpGo')?.addEventListener('click', () => pbRepublish(0));
// ⏹ 停止发布：请求后台停发（发完当前章即停），保留状态直到 SSE 报结束。任务条和 #pbStop 共用。
async function pbStopPublish() {
  const slug = (TASK.kind === 'publish' && TASK.meta) || (CUR && CUR.slug);
  if (!slug) return;
  const btn = $('#pbStop'); const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⏹ 停止中…'; }
  try {
    await pbRace(api('/api/book/publish-stop', 'POST', { book: slug }), 60000, '停止请求超时');
    taskProgress({ text: '已请求停止：发完当前章即停' });
    toast('已请求停止（发完当前章即停）');
  } catch (e) {
    const err = $('#pbErr'); if (err) err.textContent = '停止失败：' + e.message;
    if (btn) { btn.disabled = false; btn.textContent = old; }   // 停止请求本身失败时恢复按钮，让用户能重试
    throw e;   // 让任务条也知道这次停止没成，好把停止按钮放回来
  }
}
$('#pbStop').addEventListener('click', () => taskStopVia('publish', pbStopPublish));
$('#pbGo').addEventListener('click', () => pbPublish(0));
$('#pbTest').addEventListener('click', () => pbPublish(1));
// 关弹窗：若该书仍在发布，保留 SSE 让书卡徽标能在后台发布结束时自动消失；否则收流。
function pbCloseModal() {
  if (!(PB_STREAM_SLUG && PUBLISHING.has(PB_STREAM_SLUG))) pbCloseStream();
  $('#publishModal').classList.add('hidden');
}
$('#pbClose').addEventListener('click', pbCloseModal);
$('#pbCancel').addEventListener('click', pbCloseModal);
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#publishModal').addEventListener('click', (e) => { if (e.target === $('#publishModal')) pbCloseModal(); });

// ---------- 从番茄导入图书到本地 ----------
let IF_PROFILES = [], IF_BOOKS = [], IF_STREAM = null;
const IF_BOOKS_CACHE = {};
function ifCloseStream() { if (IF_STREAM) { try { IF_STREAM.close(); } catch {} IF_STREAM = null; } taskEnd('import'); }
function ifRenderProfiles() {
  const sel = $('#ifProfile');
  if (!IF_PROFILES.length) { sel.innerHTML = '<option value="">（未检测到 Unzoo 账号，请先开浏览器并登录番茄）</option>'; return; }
  sel.innerHTML = IF_PROFILES.map(p => {
    const tag = p.fanqie && p.fanqie.length ? '✓已开番茄' : (p.running ? '○运行中' : '·未启动');
    const label = p.dir && p.dir !== p.name ? `${p.name} · ${p.dir}` : p.name;
    return `<option value="${esc(p.path)}">${esc(label)}（${tag}）</option>`;
  }).join('');
}
async function ifLoadBooks(profilePath, force) {
  const sel = $('#ifBook');
  if (!profilePath) { sel.innerHTML = '<option value="">（请先选账号）</option>'; $('#ifBookId').value = ''; return; }
  if (!force && IF_BOOKS_CACHE[profilePath]) { IF_BOOKS = IF_BOOKS_CACHE[profilePath]; ifRenderBooks(); return; }
  sel.innerHTML = '<option value="">（读取番茄书籍中…）</option>';
  try {
    const r = await api('/api/fanqie/books', 'POST', { profilePath });
    IF_BOOKS = r.books || [];
    if (r.ok && IF_BOOKS.length) IF_BOOKS_CACHE[profilePath] = IF_BOOKS;
    if (!r.ok || !IF_BOOKS.length) { sel.innerHTML = `<option value="">（${r.error || '没读到书籍'}）</option>`; $('#ifBookId').value = ''; if (r.error) $('#ifErr').textContent = '读取番茄书籍：' + r.error; return; }
    ifRenderBooks();
  } catch (e) { sel.innerHTML = '<option value="">（读取失败）</option>'; $('#ifErr').textContent = '读取番茄书籍失败：' + e.message; }
}
function ifRenderBooks() {
  const sel = $('#ifBook');
  sel.innerHTML = IF_BOOKS.map(b => `<option value="${esc(b.id)}">${esc(b.title || '(无名)')} · #${esc(b.id)}</option>`).join('');
  $('#ifBookId').value = IF_BOOKS[0] ? IF_BOOKS[0].id : '';
}
$('#btnImportFanqie').addEventListener('click', async () => {
  $('#ifErr').textContent = ''; $('#ifOut').style.display = 'none'; $('#ifOut').textContent = '';
  clearModalResult('if');   // 重开弹窗 → 结果区先清空，别留上一次的清单/日志
  $('#ifGo').disabled = true; $('#ifTitle').value = '';
  $('#importFanqieModal').classList.remove('hidden');
  $('#ifProfile').innerHTML = '<option value="">（加载账号…）</option>';
  $('#ifBook').innerHTML = '<option value="">（选账号后自动加载…）</option>';
  try {
    const r = await api('/api/unzoo/profiles', 'POST', {});
    IF_PROFILES = r.profiles || []; ifRenderProfiles();
    if ($('#ifProfile').value) ifLoadBooks($('#ifProfile').value);
  } catch (e) { $('#ifErr').textContent = '取账号失败：' + e.message; IF_PROFILES = []; ifRenderProfiles(); }
});
$('#ifProfile').addEventListener('change', () => ifLoadBooks($('#ifProfile').value));
$('#ifBook').addEventListener('change', () => { $('#ifBookId').value = $('#ifBook').value; $('#ifGo').disabled = true; });
$('#ifPreview').addEventListener('click', async () => {
  const profilePath = $('#ifProfile').value, bookId = $('#ifBookId').value;
  if (!profilePath || !bookId) { $('#ifErr').textContent = '请选账号和番茄书籍'; return; }
  $('#ifErr').textContent = ''; const btn = $('#ifPreview'); const old = btn.textContent; btn.disabled = true; btn.textContent = '读取番茄中…';
  const out = $('#ifOut'); out.style.display = ''; out.textContent = '⏳ 读取卷与章节目录…';
  showModalResultText('if', '⏳ 读取卷与章节目录…');
  try {
    const r = await api('/api/fanqie/import-preview', 'POST', { profilePath, bookId });
    if (!r.ok) { out.textContent = '⛔ ' + (r.error || '预览失败'); showModalResultText('if', out.textContent); $('#ifGo').disabled = true; return; }
    out.textContent = `将导入 ${r.volumes} 卷 / ${r.chapters} 章：\n` + (r.volNames || []).map(n => '  · ' + n).join('\n');
    // 预览清单留在结果区：弹窗不关，作者照着它决定试导 3 章还是整本导
    showModalResultText('if', out.textContent);
    $('#ifGo').disabled = false;
  } catch (e) { out.textContent = '预览失败：' + e.message; showModalResultText('if', '⛔ 预览失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
});
async function ifImport(limit) {
  const profilePath = $('#ifProfile').value, bookId = $('#ifBookId').value, title = $('#ifTitle').value.trim();
  if (!profilePath || !bookId) { $('#ifErr').textContent = '请选账号和番茄书籍'; return; }
  if (!limit && !confirm('把这本番茄书整本拉到本地（含全部章节正文）？章数多时需要几分钟。')) return;
  $('#ifErr').textContent = '';
  const out = $('#ifOut'); out.style.display = '';
  const head = limit ? `🧪 已开始试导 ${limit} 章，进度：\n` : '⏳ 已开始导入整本，进度：\n';
  out.textContent = head; showModalResultText('if', head);
  $('#ifGo').disabled = true; $('#ifTest').disabled = true; $('#ifPreview').disabled = true;
  try {
    await api('/api/fanqie/import', 'POST', { profilePath, bookId, title, limit: limit || 0 });
    ifCloseStream();
    taskStart({ kind: 'import', label: (limit ? '试导 ' + limit + ' 章' : '从番茄导入整本') + (title ? ' ·《' + title + '》' : ''), meta: bookId });
    IF_STREAM = new EventSource(`${API}/api/stream?book=${encodeURIComponent('__import_' + bookId)}`);
    IF_STREAM.addEventListener('log', ev => {
      let e; try { e = JSON.parse(ev.data); } catch { return; }
      if (e.source !== 'import') return;
      const tag = e.level === 'error' ? '✖' : e.level === 'warn' ? '⚠' : e.level === 'act' ? '▶' : '·';
      out.textContent += `${tag} ${e.msg}\n`; out.scrollTop = out.scrollHeight;
      appendModalResultText('if', `${tag} ${e.msg}\n`);
      if (TASK.kind === 'import') taskProgress({ text: e.msg });
      if (/从番茄导入结束|从番茄导入异常/.test(e.msg)) {
        ifCloseStream(); $('#ifTest').disabled = false; $('#ifPreview').disabled = false; $('#ifGo').disabled = false;
        out.textContent += '\n——（结束）——\n'; out.scrollTop = out.scrollHeight;
        appendModalResultText('if', '\n——（结束，弹窗不自动关；结果留在这儿）——\n');
        refresh();
        if (/导入结束/.test(e.msg)) toast('导入完成，已加入书架');
      }
    });
    IF_STREAM.onerror = () => {};
    toast(limit ? `已开始试导 ${limit} 章` : '已开始导入，进度见下方');
  } catch (e) {
    taskEnd('import');
    $('#ifErr').textContent = '导入失败：' + e.message;
    showModalResultText('if', '⛔ 导入失败：' + e.message);
    $('#ifGo').disabled = false; $('#ifTest').disabled = false; $('#ifPreview').disabled = false;
  }
}
$('#ifGo').addEventListener('click', () => ifImport(0));
$('#ifTest').addEventListener('click', () => ifImport(3));
function ifCloseModal() { ifCloseStream(); $('#importFanqieModal').classList.add('hidden'); }
$('#ifClose').addEventListener('click', ifCloseModal);
$('#ifCancel').addEventListener('click', ifCloseModal);
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#importFanqieModal').addEventListener('click', (e) => { if (e.target === $('#importFanqieModal')) ifCloseModal(); });

// ---------- 完本 ----------
function flSync() {
  const b = (STATE.books.find(x => x.slug === CUR?.slug) || CUR || {});
  const st = b.status || '连载中';
  const fq = b.fanqie?.status ? `　|　番茄：${b.fanqie.status}${(st === '已完本' && b.fanqie.status !== '已完结') ? ' ⚠ 内部已完本但平台未完结' : ''}` : '';
  $('#flStatus').textContent = '内部状态：' + st + fq;
  $('#flEnter').disabled = (st === '收尾中' || st === '已完本');
}
function openFinale() {
  if (!CUR) return;
  $('#flErr').textContent = ''; $('#flResult').classList.add('hidden'); $('#flCritique').textContent = '';
  const co = $('#flClosureOut'); if (co) { co.style.display = 'none'; co.textContent = ''; }
  flSync();
  $('#finaleModal').classList.remove('hidden');
}
function setStatusLocal(s) { if (CUR) CUR.status = s; const b = STATE.books.find(x => x.slug === CUR?.slug); if (b) b.status = s; flSync(); }
$('#btnFinale').addEventListener('click', openFinale);
function flCloseModal() { flCloseStream && flCloseStream(); $('#finaleModal').classList.add('hidden'); }
$('#flClose').addEventListener('click', flCloseModal);
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#finaleModal').addEventListener('click', (e) => { if (e.target === $('#finaleModal')) flCloseModal(); });
$('#flEnter').addEventListener('click', async () => {
  if (!CUR) return;
  $('#flErr').textContent = ''; $('#flEnter').disabled = true;
  try {
    const r = await api('/api/book/finale', 'POST', { book: CUR.slug, on: true });
    setStatusLocal(r.status);
    toast(r.live ? '已进入收尾 → 已穿插收束令' : '已进入收尾，下次写作即开始收束冲刺');
  } catch (e) { $('#flErr').textContent = e.message; $('#flEnter').disabled = false; }
});
$('#flApply').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#flApply'); btn.disabled = true;
  try {
    const r = await api('/api/book/apply-review', 'POST', { book: CUR.slug, kind: 'ending' });
    $('#finaleModal').classList.add('hidden');
    if (r.mode === 'started') { setWriting(true); openStream(CUR.slug); }
    toast(r.mode === 'inserted' ? '已让作者按完本审稿补写结局' : '已开窗：作者按完本审稿补写结局');
  } catch (e) { $('#flErr').textContent = e.message; }
  finally { btn.disabled = false; }
});
$('#flAfterword').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#flAfterword'); const old = btn.textContent; btn.disabled = true; btn.textContent = '发指令中…';
  $('#flErr').textContent = '';
  try {
    const r = await api('/api/book/afterword', 'POST', { book: CUR.slug });
    if (r.mode === 'opened') { setWriting(true); openStream(CUR.slug); }
    toast(r.mode === 'inserted' ? '已穿插指令：作者补写《完本感言/尾声》' : '已开窗：作者补写《完本感言/尾声》');
  } catch (e) { $('#flErr').textContent = e.message; }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#flReview').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#flReview'); const old = btn.textContent; btn.disabled = true; btn.textContent = '完本审稿中…（约1-2分钟）';
  $('#flErr').textContent = ''; $('#flResult').classList.add('hidden');
  try {
    const r = await api('/api/book/review-ending', 'POST', { book: CUR.slug });
    $('#flMeta').textContent = `${r.pass ? '✅ 判定：可完本' : '⚠️ 判定：未完本（还有未收束项）'} ｜ 主编：${modelName(r.editorModel)} ｜ reviews/${r.file}`;
    $('#flCritique').textContent = r.critique || '（无内容）';
    $('#flResult').classList.remove('hidden');
  } catch (e) { $('#flErr').textContent = '失败：' + e.message; }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#flUndo').addEventListener('click', async () => {
  if (!CUR) return;
  try { const r = await api('/api/book/status', 'POST', { book: CUR.slug, status: '连载中' }); setStatusLocal(r.status); toast('已撤销收尾，恢复连载中'); }
  catch (e) { $('#flErr').textContent = e.message; }
});
$('#flMark').addEventListener('click', async () => {
  if (!CUR) return;
  try { const r = await api('/api/book/status', 'POST', { book: CUR.slug, status: '已完本' }); setStatusLocal(r.status); toast('已标记为「已完本」'); }
  catch (e) { $('#flErr').textContent = e.message; }
});

// ---------- 完结收口（内部完本 → 番茄平台完结）----------
let FL_STREAM = null;
function flCloseStream() { if (FL_STREAM) { try { FL_STREAM.close(); } catch {} FL_STREAM = null; } }
// 把番茄 SSE 日志滚进 flClosureOut，命中 endRe 时复位按钮。
function flStreamFanqie(endRe, onEnd) {
  const out = $('#flClosureOut'); out.style.display = ''; out.scrollTop = out.scrollHeight;
  flCloseStream();
  FL_STREAM = new EventSource(`${API}/api/stream?book=${encodeURIComponent(CUR.slug)}`);
  FL_STREAM.addEventListener('log', ev => {
    let e; try { e = JSON.parse(ev.data); } catch { return; }
    if (e.source !== 'fanqie') return;
    const tag = e.level === 'error' ? '✖' : e.level === 'warn' ? '⚠' : e.level === 'act' ? '▶' : '·';
    out.textContent += `${tag} ${e.msg}\n`; out.scrollTop = out.scrollHeight;
    if (endRe.test(e.msg)) { flCloseStream(); out.textContent += '\n——（结束）——\n'; out.scrollTop = out.scrollHeight; if (onEnd) onEnd(); }
  });
  FL_STREAM.onerror = () => {};
}
function flRenderReport(r) {
  const out = $('#flClosureOut'); out.style.display = '';
  const sym = c => c.level === 'info' ? (c.ok ? '✅' : 'ℹ️') : c.level === 'hard' ? (c.ok ? '✅' : '❌') : (c.ok ? '✅' : '⚠️');
  const lines = [];
  lines.push(r.ready ? '【完结就绪】内容已落地、内部已完本，可去番茄申请完结。' : '【尚未就绪】见下方未过项（❌为硬指标，必须满足）。');
  lines.push('');
  for (const c of (r.checks || [])) lines.push(`${sym(c)} ${c.label} — ${c.detail}`);
  if (r.fanqie && r.fanqie.ok) lines.push('', `番茄：${r.fanqie.status}${r.fanqie.signed ? '·已签约' : ''}｜${r.fanqie.totalWordsText || '?'}｜最新 第${r.fanqie.lastChapterNum}章 ${r.fanqie.lastChapterTitle || ''}`);
  else if (r.fanqie && r.fanqie.error) lines.push('', `⚠ 番茄状态读取失败：${r.fanqie.error}`);
  if (r.mismatch && r.mismatch.length) lines.push('', '⚠ 对账提示：' + r.mismatch.join('；'));
  if (r.note) lines.push('', '— 可发给编辑的完结说明 —', r.note);
  out.textContent = lines.join('\n'); out.scrollTop = 0;
}
$('#flLogicAudit').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#flLogicAudit'); const old = btn.textContent; btn.disabled = true; btn.textContent = '体检中…';
  $('#flErr').textContent = '';
  const out = $('#flClosureOut'); out.style.display = ''; out.textContent = '⏳ 正在扫描全书逻辑、AI 痕迹与未同步精修章…\n';
  try {
    const r = await api('/api/book/pre-finish-audit', 'POST', { book: CUR.slug });
    const lines = [];
    lines.push(r.readyToFinish
      ? '【完结前体检通过】未发现阻塞项，可人工前往平台确认申请完结（软件绝不自动提交完结）。'
      : '【严禁直接申请完结】检测到以下阻塞项，必须先修复并同步到平台：');
    lines.push('');
    for (const b of (r.blockers || [])) lines.push(`❌ ${b}`);
    const lg = r.logic || {};
    lines.push(`📚 扫描范围：共 ${lg.chapterCount || 0} 章（最大第 ${lg.maxChapter || 0} 章）`);
    lines.push(r.unsyncedCount > 0
      ? `⚠️ 未同步精修章：${r.unsyncedCount} 章（来源：${r.unsyncedSource}）→ 第 ${(r.unsyncedChapters || []).slice(0, 20).join('、')}${r.unsyncedCount > 20 ? '…' : ''} 章`
      : '✅ 未同步精修章：0 章（本地与平台一致）');
    lines.push((lg.missingNums || []).length
      ? `⚠️ 缺失章号：${lg.missingNums.slice(0, 20).join('、')}`
      : '✅ 章节连号：无缺章');
    lines.push((lg.resurrections || []).length
      ? `❌ 疑似死而复生：${lg.resurrections.map(x => `${x.name}(第${x.diedAt}章死→第${x.laterChapters.slice(0, 5).join(',')}章再出场)`).join('；')}`
      : '✅ 角色生死逻辑：未发现死而复生穿帮');
    lines.push((lg.duplicateParagraphs || []).length
      ? `⚠️ 重复段落：${lg.duplicateParagraphs.slice(0, 10).map(x => `第${x.num}章(${x.count}处)`).join('、')}`
      : '✅ 段落查重：无重复段');
    const aiCnt = lg.aiSymbols?.flaggedChapters?.length || 0;
    lines.push(aiCnt > 0
      ? `⚠️ AI 符号/套话命中：${aiCnt} 章（如第 ${lg.aiSymbols.flaggedChapters.slice(0, 12).map(x => x.num).join('、')} 章）`
      : '✅ AI 痕迹符号：全书清零');
    lines.push(lg.finale?.ok
      ? '✅ 完本产物：尾声/完本感言与收尾标记齐备'
      : `❌ 完本产物缺失：${(lg.finale?.missing || []).join('、')}`);
    out.textContent = lines.join('\n'); out.scrollTop = 0;
  } catch (e) { $('#flErr').textContent = '逻辑体检失败：' + e.message; out.textContent = ''; }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#flReport').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#flReport'); const old = btn.textContent; btn.disabled = true; btn.textContent = '对账中…（读番茄约10秒）';
  $('#flErr').textContent = ''; $('#flClosureOut').style.display = ''; $('#flClosureOut').textContent = '⏳ 读取本地 + 番茄状态，生成完结就绪报告…\n';
  try {
    const r = await api('/api/book/completion-report', 'POST', { book: CUR.slug });
    flRenderReport(r);
    // 番茄状态回写到卡片（双状态可视化）
    if (r.fanqie?.ok) { const b = STATE.books.find(x => x.slug === CUR.slug); if (b) b.fanqie = { status: r.fanqie.status }; if (CUR) CUR.fanqie = { status: r.fanqie.status }; }
  } catch (e) { $('#flErr').textContent = '报告失败：' + e.message; $('#flClosureOut').textContent = ''; }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#flClosure').addEventListener('click', async () => {
  if (!CUR) return;
  if (!confirm(`完结收口：把番茄还没有的收尾新章（含尾声/完本感言）发齐到《${CUR.title}》，并对账平台状态。\n（只发新章、按章号去重，不提交"完结申请"。）确认？`)) return;
  $('#flErr').textContent = '';
  const out = $('#flClosureOut'); out.style.display = ''; out.textContent = '⏳ 已开始完结收口，进度：\n';
  const btn = $('#flClosure'); btn.disabled = true; const old = btn.textContent; btn.textContent = '收口中…';
  try {
    await api('/api/book/finale-closure', 'POST', { book: CUR.slug });
    flStreamFanqie(/完结收口结束|完结收口异常|完结收口：/, () => { btn.disabled = false; btn.textContent = old; });
  } catch (e) { $('#flErr').textContent = '收口失败：' + e.message; btn.disabled = false; btn.textContent = old; }
});
$('#flLocate').addEventListener('click', async () => {
  if (!CUR) return;
  $('#flErr').textContent = '';
  const out = $('#flClosureOut'); out.style.display = ''; out.textContent = '⏳ 只读探测番茄"申请完结"入口（不会提交任何不可逆动作）…\n';
  const btn = $('#flLocate'); btn.disabled = true; const old = btn.textContent; btn.textContent = '探测中…';
  try {
    await api('/api/book/locate-completion', 'POST', { book: CUR.slug });
    flStreamFanqie(/完结入口探测结束|探测完结入口异常/, () => { btn.disabled = false; btn.textContent = old; });
  } catch (e) { $('#flErr').textContent = '探测失败：' + e.message; btn.disabled = false; btn.textContent = old; }
});

// ---------- 大纲审稿 ----------
function openOutline() {
  if (!CUR) return;
  $('#olErr').textContent = ''; $('#olResult').classList.add('hidden');
  $('#olCritique').textContent = ''; $('#olMeta').textContent = '';
  const b = STATE.books.find(x => x.slug === CUR.slug) || CUR;
  const st = b.stats || {};
  const vols = st.volumes || [];
  $('#olBookInfo').textContent = `（共 ${st.chapters || 0} 章` + (vols.length ? ` · ${vols.length} 卷` : '') + '）';
  $('#olScope').innerHTML = ['<option value="立项">立项 / 全书大纲</option>']
    .concat(vols.map(v => `<option value="${esc(v)}">${esc(v)} 大纲</option>`)).join('');
  $('#olStart').disabled = false; $('#olStart').textContent = '开始审稿 ▶';
  $('#outlineModal').classList.remove('hidden');
  olLoadExistingList();
}

// 列出 reviews/ 下已有的大纲审稿报告。
// 为什么要有这一栏：审稿门的"逐条挑"只在卷边界那一刻存在，状态在内存里，引擎一重启就没了；
// 而报告是文件，一直躺在硬盘上。没有这个入口的话，那份 30KB 的报告就只能靠人肉搬运。
async function olLoadExistingList() {
  const sel = $('#olExisting'); if (!sel || !CUR) return;
  sel.innerHTML = '<option value="">（读取中…）</option>';
  try {
    const r = await api('/api/book/outline-reviews', 'POST', { book: CUR.slug });
    const list = r.reviews || [];
    if (!list.length) { sel.innerHTML = '<option value="">（还没有审稿报告，先点上面「开始审稿」）</option>'; return; }
    sel.innerHTML = list.map(x => {
      const when = x.mtime ? new Date(x.mtime).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
      return `<option value="${esc(x.file)}">${esc(x.scope || x.file)}｜${x.items} 条意见｜${esc(when)}</option>`;
    }).join('');
  } catch (e) { sel.innerHTML = '<option value="">（读取失败：' + esc(e.message) + '）</option>'; }
}

$('#olLoadExisting')?.addEventListener('click', async () => {
  if (!CUR) return;
  const file = $('#olExisting').value;
  if (!file) { $('#olErr').textContent = '先选一份报告'; return; }
  const btn = $('#olLoadExisting'); btn.disabled = true; const old = btn.textContent; btn.textContent = '载入中…';
  $('#olErr').textContent = '';
  try {
    const r = await api('/api/book/outline-review-load', 'POST', { book: CUR.slug, file });
    $('#outlineModal').classList.add('hidden');
    await showReviewBar();          // 复用原来那条"逐条挑"的动作条，不另造流程
    toast(`已载入 ${r.items.length} 条意见（${r.scope}），勾完点「让作者按此修订」`);
  } catch (e) { $('#olErr').textContent = '载入失败：' + e.message; }
  finally { btn.disabled = false; btn.textContent = old; }
});
$('#btnOutline').addEventListener('click', openOutline);
// 「从正文补回设定和大纲」——走【分层归纳】新管线，不再走"通读全书"的老指令。
// 病根（2026-09-19）：这个按钮原来调 /api/book/rebuild-outline，那条指令第一步写着
// 「通读 chapters/ 下所有已写章节」——大乾女帝 523 章 145 万字，任何模型都装不下，
// 只能读个开头往下编。落盘证据：那本书 523 章，outlines/ 里只有一个卷01。
// 新管线（rebuild-outline2）逐章摘要 → 按卷据摘要生成分章大纲，可断点续、可增量。
// 【之前新管线做好了却没接到这个按钮上】——吕布那本是在命令行里跑的，
// 作者在应用里点，拿到的还是坏的那条路。这里补上。
$('#btnRebuildOutline').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#btnRebuildOutline'); const old = btn.textContent;
  let prog = null;
  try { prog = await api('/api/book/digest-progress?book=' + encodeURIComponent(CUR.slug)); } catch {}
  if (prog?.running) {
    if (confirm(`这本书的大纲正在重建（梗概 ${prog.done}/${prog.total}）。要停下吗？已完成的部分会保留，下次接着跑。`)) {
      try { await api('/api/book/rebuild-outline-stop', 'POST', { book: CUR.slug }); toast('已请求停止——当前这一批跑完就停'); } catch (e) { toast('停止失败：' + e.message); }
    }
    return;
  }
  const total = prog?.total || 0, done = prog?.done || 0, left = Math.max(0, total - done);
  // 给一个真实的时间预期：实测约 10 秒/章（吕布 86 章 15 分钟）。长耗时动作不说要多久，作者只会以为卡死了。
  const mins = Math.max(1, Math.round((left * 10 + 240) / 60));
  const msg = total
    ? `据已写正文重建【各卷分章大纲】（不写新正文、不动已写章节）。\n\n共 ${total} 章，已有梗概 ${done} 章，还差 ${left} 章。\n预计约 ${mins} 分钟，可随时停，已完成的会保留、下次接着跑。\n\n确定开始？`
    : '据已写正文重建【各卷分章大纲】（不写新正文、不动已写章节）。确定开始？';
  if (!confirm(msg)) return;
  btn.disabled = true; btn.textContent = '启动中…';
  try {
    const r = await api('/api/book/rebuild-outline2', 'POST', { book: CUR.slug });
    openStream(CUR.slug);   // 进度走日志：梗概 12/86 → 24/86 …
    toast(r.already ? '这本书的大纲已经在重建了，进度看下方日志' : `已开始重建大纲（用 ${r.model}）——进度看下方日志，再点一次这个按钮可以停`);
    setTimeout(() => renderBoard(CUR.slug), 1500);
  } catch (e) { toast('重建失败：' + e.message); }
  finally { btn.disabled = false; btn.textContent = old; }
});
// 「签约诊断」——把 2026-09-19 手工查王莽签约被拒的那套流程固化成一个按钮。只读。
$('#btnSignDiag')?.addEventListener('click', async () => {
  if (!CUR) return;
  const b = getBookBySlug(CUR.slug) || CUR;
  if (!b.publish?.bookId) { toast('这本书还没绑定番茄作品——先在「发布到番茄」里选账号和书'); return; }
  if (b.signDiag?.at && confirm(`上次诊断是 ${new Date(b.signDiag.at).toLocaleString('zh-CN')}。\n\n确定 = 直接看上次的报告\n取消 = 重新诊断一次`)) {
    openReaderAt(b, 'reviews/签约诊断.md').catch(() => toast('上次的报告没找到，重新诊断一次吧'));
    return;
  }
  // 说清楚要干什么、要多久、会不会动番茄上的东西——长耗时 + 碰外部账号的动作，这三句必须先讲
  if (!confirm('签约诊断会：\n· 打开番茄后台，读签约进度和章节定时表（只读，不改任何东西）\n· 按签约编辑的标准评估编辑看得到的已发布章节\n\n约 5–8 分钟，进度看下方日志。开始？')) return;
  const btn = $('#btnSignDiag'); const old = btn.textContent; btn.disabled = true; btn.textContent = '诊断中…';
  try {
    const r = await api('/api/book/sign-diagnose', 'POST', { book: CUR.slug });
    openStream(CUR.slug);
    toast(r.already ? '这本书正在诊断，进度看下方日志' : '已开始签约诊断——完成后报告在 reviews/签约诊断.md，此刻卡也会显示结论');
  } catch (e) { toast('签约诊断启动失败：' + e.message); }
  finally { setTimeout(() => { btn.disabled = false; btn.textContent = old; }, 3000); }
});
// 「诊断这本书」——不连番茄也能问"这书哪儿不行"：指标 + 换个模型当责编读黄金三章。只读。
$('#btnDiagnose')?.addEventListener('click', async () => {
  if (!CUR) return;
  if (!confirm('诊断会：\n· 量一遍段落长度、套话、形容词堆砌、比喻这些指标\n· 让另一个模型当责编读黄金三章和抽样章\n· 出一份带章号的必办清单（reviews/改造诊断.md）\n\n只读，不改正文。约 3–6 分钟。开始？')) return;
  const btn = $('#btnDiagnose'); const old = btn.textContent; btn.disabled = true; btn.textContent = '诊断中…';
  try {
    await api('/api/book/diagnose', 'POST', { book: CUR.slug });
    openStream(CUR.slug);
    toast('已开始诊断——完成后报告在 reviews/改造诊断.md，「改造这本书」会直接拿它当必办清单');
  } catch (e) { toast('诊断启动失败：' + e.message); }
  finally { setTimeout(() => { btn.disabled = false; btn.textContent = old; }, 3000); }
});

// 「让它读一遍挑毛病」——阅读复核单独可跑（以前只能跟在改造流水线最后，引擎一断就没了）
$('#btnReadReview')?.addEventListener('click', async () => {
  if (!CUR) return;
  const b2 = getBookBySlug(CUR.slug) || CUR;
  const maxCh = b2.stats?.chapters || 0;
  const range = prompt(`读哪些章？（格式：起-止，留空=全书）

换一个模型只读不量，专挑：空钩子、逻辑断裂、人物失格、情绪落空。`, maxCh ? `1-${Math.min(maxCh, 20)}` : '');
  if (range === null) return;
  const m2 = String(range).trim().match(/^(d+)s*[-–]s*(d+)$/);
  try {
    await api('/api/book/read-review', 'POST', { book: CUR.slug, from: m2 ? +m2[1] : 1, to: m2 ? +m2[2] : 0 });
    openStream(CUR.slug);
    toast('已开始阅读复核——完成后结果在 reviews/阅读复核-*.md');
  } catch (e) { toast('阅读复核启动失败：' + e.message); }
});
// 「改造这本书」——救书流水线：分批改 → 质检 → 返工 → 阅读复核。会覆盖正文，所以在危险区。
$('#btnOverhaul')?.addEventListener('click', async () => {
  if (!CUR) return;
  const b = getBookBySlug(CUR.slug) || CUR;
  const maxCh = b.stats?.chapters || 0;
  const range = prompt(`改造哪些章？（格式：起-止，留空=全书 1-${maxCh || '末章'}）\n\n每 10 章一批，改完自动质检（套话/堆砌/比喻/字数保留/感官细节），不达标自动返工；\n撞模型额度会等恢复再接着跑；中途停了也能续跑。`, maxCh ? `1-${Math.min(maxCh, 30)}` : '');
  if (range === null) return;
  const m = String(range).trim().match(/^(\d+)\s*[-–]\s*(\d+)$/);
  const from = m ? +m[1] : 1, to = m ? +m[2] : 0;
  // 两种模式差别很大：精修一个字剧情都不动；结构改造允许按必办清单改情节
  //（诊断说"承诺没兑现/设定前后打架/爽点迟到"时，非用结构改造不可——精修的硬约束会把这些挡在门外）
  const rebuild = !confirm(`要改造《${b.title}》第 ${from}–${to || '末'} 章，选哪种？\n\n确定 = 文风精修：只调语言，剧情一个字不动\n取消 = 结构改造：允许按必办清单改剧情（改事件结果、提前爽点、补设定交代）\n\n两种都不会新增章节，每批自动 git 存档可回退。`);
  if (!confirm(`确认：对《${b.title}》第 ${from}–${to || '末'} 章做【${rebuild ? '结构改造（会改剧情）' : '文风精修（不改剧情）'}】。\n\n必办清单取自 reviews/改造诊断.md 或 签约诊断.md——没有的话建议先点「诊断这本书」。\n\n开始？`)) return;
  try {
    const r = await api('/api/book/overhaul/start', 'POST', { book: CUR.slug, from, to, batchSize: 10, readCheck: true, mode: rebuild ? 'rebuild' : 'polish' });
    openStream(CUR.slug);
    toast(r.already ? '这本书已经在改造中' : `已开始改造（必办清单 ${r.mustFix || 0} 条）——进度看下方卡片和日志`);
    ovhPoll(true);
  } catch (e) { toast('改造启动失败：' + e.message); }
});
$('#btnOverhaulStop')?.addEventListener('click', async () => {
  if (!CUR) return;
  const force = confirm('确定 = 本批做完就停（推荐，不会丢半章）\n取消 = 立刻停，连窗口一起收');
  try { await api('/api/book/overhaul/stop', 'POST', { book: CUR.slug, force: !force }); toast(force ? '本批做完就停' : '已立刻停止'); } catch (e) { toast('停止失败：' + e.message); }
});

// 「按复核意见定点修」——把阅读复核挑出的问题逐批落实（只改被点名的地方）
$('#btnApplyReadReview')?.addEventListener('click', async () => {
  if (!CUR) return;
  const range = prompt('修哪些章？（格式：起-止，留空=报告里全部）', '');
  if (range === null) return;
  const m3 = String(range).trim().match(/^(d+)s*[-–]s*(d+)$/);
  if (!confirm('会按 reviews/阅读复核-*.md 的意见改这些章的正文（自动 git 存档，可回退）。开始？')) return;
  try {
    const r = await api('/api/book/apply-read-review', 'POST', { book: CUR.slug, from: m3 ? +m3[1] : 0, to: m3 ? +m3[2] : 0 });
    openStream(CUR.slug);
    toast(`已开始定点修（${r.items} 条意见）`);
    ovhPoll(true);
  } catch (e) { toast('定点修启动失败：' + e.message); }
});
// 改造进度轮询：跑着的时候 10 秒一次，停了就不再问（别给引擎添无谓负担）
let ovhTimer = null;
async function ovhPoll(force = false) {
  const box = $('#ovhBox'); if (!box || !CUR) return;
  let r; try { r = await api('/api/book/overhaul/status?book=' + encodeURIComponent(CUR.slug)); } catch { return; }
  const st = r.state;
  if (!st && !force) { box.classList.add('hidden'); return; }
  box.classList.remove('hidden');
  const label = { running: '改造中', 'waiting-quota': '等模型额度恢复', done: '已完成', stopped: '已停止', error: '出错了' }[st?.status] || '未开始';
  $('#ovhTitle').textContent = `改造进度 · ${label}`;
  $('#ovhFill').style.width = (r.percent || 0) + '%';
  const wait = st?.status === 'waiting-quota' && st.waitUntil ? `，预计 ${new Date(st.waitUntil).toLocaleTimeString('zh-CN')} 恢复` : '';
  $('#ovhMsg').textContent = `第 ${st?.from || 1}–${st?.to || '?'} 章：${r.done}/${r.total} 批完成${wait}`
    + (r.changed?.length ? `　｜ 待重发 ${r.changed.length} 章` : '');
  $('#ovhIssues').textContent = (st?.issues || []).slice(0, 3).join('；');
  if (ovhTimer) clearTimeout(ovhTimer);
  if (r.running || st?.status === 'waiting-quota') ovhTimer = setTimeout(ovhPoll, 10000);
}

$('#olApply').addEventListener('click', async () => {
  if (!CUR) return;
  const scope = $('#olScope').value;
  const btn = $('#olApply'); btn.disabled = true;
  try {
    const r = await api('/api/book/apply-review', 'POST', { book: CUR.slug, scope, kind: 'outline' });
    $('#outlineModal').classList.add('hidden');
    if (r.mode === 'started') { setWriting(true); openStream(CUR.slug); }
    toast(r.mode === 'inserted' ? `已让作者按审稿修订【${scope}】大纲` : `已开窗：作者按审稿修订【${scope}】大纲`);
  } catch (e) { $('#olErr').textContent = e.message; }
  finally { btn.disabled = false; }
});
$('#olClose').addEventListener('click', () => $('#outlineModal').classList.add('hidden'));
$('#olCancel').addEventListener('click', () => $('#outlineModal').classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#outlineModal').addEventListener('click', (e) => { if (e.target === $('#outlineModal')) $('#outlineModal').classList.add('hidden'); });
$('#olStart').addEventListener('click', async () => {
  if (!CUR) return;
  const scope = $('#olScope').value;
  const inject = $('#olInject').checked;
  $('#olStart').disabled = true; $('#olStart').textContent = '主编审稿中…（约 1–2 分钟）';
  $('#olErr').textContent = ''; $('#olResult').classList.add('hidden');
  try {
    const r = await api('/api/book/review-outline', 'POST', { book: CUR.slug, scope, inject });
    $('#olMeta').textContent = `主编模型：${r.editorModel} ｜ 已写入 reviews/${r.file}` + (inject ? ' ｜ 已穿插给作者修订' : '');
    $('#olCritique').textContent = r.critique || '（无内容）';
    $('#olResult').classList.remove('hidden');
    $('#olStart').textContent = '重新审稿 ▶';
    toast('审稿完成：' + scope);
  } catch (e) { $('#olErr').textContent = '失败：' + e.message; $('#olStart').textContent = '开始审稿 ▶'; }
  finally { $('#olStart').disabled = false; }
});

// ---------- 文风 ----------
let ST_REC = null; // AI 推荐结果(带 tweak)
function openStyle() {
  if (!CUR) return;
  ST_REC = null;
  const b = STATE.books.find(x => x.slug === CUR.slug) || CUR;
  const presets = (STATE.styles || []).map(s => `<option value="${s.id}">${esc(s.name)}（${esc(s.short)}）</option>`).join('');
  $('#stSelect').innerHTML = presets;
  if (b.style && b.style.id) $('#stSelect').value = b.style.id;
  $('#stRec').textContent = b.style ? ('当前文风：' + b.style.name + (b.style.tweak ? ' · ' + b.style.tweak : '')) : '当前未设定文风';
  $('#stErr').textContent = '';
  $('#styleModal').classList.remove('hidden');
}
$('#btnStyle').addEventListener('click', openStyle);
$('#stClose').addEventListener('click', () => $('#styleModal').classList.add('hidden'));
$('#stCancel').addEventListener('click', () => $('#styleModal').classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#styleModal').addEventListener('click', (e) => { if (e.target === $('#styleModal')) $('#styleModal').classList.add('hidden'); });
$('#stAiRec').addEventListener('click', async () => {
  if (!CUR) return;
  const b = STATE.books.find(x => x.slug === CUR.slug) || CUR;
  $('#stAiRec').disabled = true; $('#stRec').textContent = 'AI 据题材分析中…'; $('#stErr').textContent = '';
  try {
    const r = await api('/api/book/recommend-style', 'POST', { theme: b.genre || b.title, model: b.model || STATE.config.defaultModel });
    ST_REC = r.style;
    $('#stSelect').value = r.style.id;
    $('#stRec').textContent = '🤖 推荐：' + r.style.name + '——' + (r.style.reason || '') + (r.style.tweak ? '｜微调：' + r.style.tweak : '');
  } catch (e) { $('#stRec').textContent = ''; $('#stErr').textContent = '推荐失败：' + e.message; }
  finally { $('#stAiRec').disabled = false; }
});
$('#stApply').addEventListener('click', async () => {
  if (!CUR) return;
  const id = $('#stSelect').value;
  // 若 AI 推荐的就是当前选中的，连带 tweak 一起存
  const style = (ST_REC && ST_REC.id === id) ? { id, tweak: ST_REC.tweak } : id;
  $('#stApply').disabled = true; $('#stErr').textContent = '应用中…';
  try {
    await api('/api/book/set-style', 'POST', { book: CUR.slug, style });
    await refresh();
    const nb = STATE.books.find(x => x.slug === CUR.slug); if (nb) CUR = nb;
    $('#styleModal').classList.add('hidden'); toast('文风已设为：' + (nb?.style?.name || id));
  } catch (e) { $('#stErr').textContent = '失败：' + e.message; }
  finally { $('#stApply').disabled = false; }
});

// ---------- 📚 对标风格学习 ----------
function openRefStyle() {
  if (!CUR) return;
  $('#rsModel').innerHTML = STATE.models.map(m => `<option value="${m.id}" ${m.available ? '' : 'disabled'}>${esc(m.name)}${m.available ? '' : '（未装）'}</option>`).join('');
  $('#rsModel').value = CUR.model || STATE.config.defaultModel;
  $('#rsSample').value = ''; $('#rsUrl').value = ''; $('#rsName').value = ''; $('#rsRules').value = '';
  if ($('#rsMulti')) $('#rsMulti').checked = false;
  if ($('#rsFile')) $('#rsFile').value = '';
  $('#rsResultWrap').classList.add('hidden'); $('#rsSave').classList.add('hidden');
  $('#rsErr').textContent = '';
  $('#refStyleModal').classList.remove('hidden');
  // 异步加载 Unzoo 账号(供番茄链接选 profile)
  api('/api/unzoo/profiles', 'POST', {}).then(r => {
    const ps = (r.profiles || r.data?.profiles || (Array.isArray(r) ? r : [])) || [];
    $('#rsProfile').innerHTML = '<option value="">（选 Unzoo 账号）</option>' +
      ps.map(p => `<option value="${esc(p.path || p.profile_path || '')}">${esc(p.name || p.label || p.path)}</option>`).join('');
  }).catch(() => { $('#rsProfile').innerHTML = '<option value="">（未连上 Unzoo）</option>'; });
}
$('#btnRefStyle').addEventListener('click', openRefStyle);

// ---------- 创作台：大白话改设定 / 大纲 ----------
let ST_TARGET = 'bible';
async function openStudio() {
  if (!CUR) return;
  ST_TARGET = 'bible';
  $('#stAsk').value = ''; $('#sdErr').textContent = '';
  $('#stTarget').querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('active', b.dataset.t === 'bible'));
  $('#stVolWrap').classList.add('hidden');
  $('#studioModal').classList.remove('hidden');
  try {
    const t = await api('/api/book/files?book=' + encodeURIComponent(CUR.slug));
    const outs = (t.outlines || []).filter(o => /卷\s*\d+/.test(o.name || o.rel || ''));
    $('#stVol').innerHTML = outs.map(o => {
      const nm = o.name || o.rel || '';
      const m = nm.match(/卷\s*0*\d+[^./\\]*/);
      const scope = (m ? m[0] : nm).replace(/分章大纲.*$/, '').trim();
      return `<option value="${esc(scope)}">${esc(nm)}</option>`;
    }).join('') || '<option value="">（还没有分卷大纲）</option>';
  } catch { $('#stVol').innerHTML = '<option value="">（读取卷列表失败）</option>'; }
}
$('#btnStudio') && $('#btnStudio').addEventListener('click', openStudio);
// 改名·全书替换（先预览命中数，确认再改，git 可回退）
$('#stRenameGo') && $('#stRenameGo').addEventListener('click', async () => {
  if (!CUR) return;
  const from = $('#stFrom').value.trim(), to = $('#stTo').value.trim();
  if (!from || !to) { $('#stRenameHint').textContent = '原名和新名都要填'; return; }
  $('#stRenameGo').disabled = true;
  try {
    const pv = await api('/api/book/rename-entity', 'POST', { book: CUR.slug, from, to, preview: true });
    if (!pv.count) { $('#stRenameHint').textContent = `全书没找到「${from}」，检查下有没有写错`; return; }
    if (!confirm(`把全书的「${from}」替换成「${to}」——共 ${pv.count} 处、${pv.files} 个文件（含已写章节+大纲+设定+台账）。\n已自动 git 存档，不满意可回退。确定？`)) return;
    $('#stRenameHint').textContent = '替换中…';
    const r = await api('/api/book/rename-entity', 'POST', { book: CUR.slug, from, to });
    $('#stRenameHint').innerHTML = `✅ 已把「${from}」→「${to}」全书替换 ${r.count} 处（${r.files} 文件）。已写章节/大纲/设定都改了。`;
    $('#stFrom').value = ''; $('#stTo').value = '';
    toast(`改名完成：${from} → ${to}（${r.count} 处）`);
  } catch (e) { $('#stRenameHint').textContent = '失败：' + e.message; }
  finally { $('#stRenameGo').disabled = false; }
});
// AI 智能改名（人名：AI 通读全书辨认所有叫法后一致改，不误伤，不写正文）
$('#stAiRename') && $('#stAiRename').addEventListener('click', async () => {
  if (!CUR) return;
  const from = $('#stFrom').value.trim(), to = $('#stTo').value.trim();
  if (!from || !to) { $('#stRenameHint').textContent = '原名和新名都要填'; return; }
  if (!confirm(`让 AI 通读全书，把角色「${from}」的所有叫法(全名/小名/别人的各种称呼)一致改成「${to}」，不动同姓的人/地名/系统名。\n已自动 git 存档可回退。比机械替换慢但不会改崩，确定？`)) return;
  $('#stAiRename').disabled = true; $('#stRenameHint').textContent = 'AI 正在通读全书、辨认叫法后改…（看下方日志/镜像，别关窗）';
  try {
    const r = await api('/api/book/ai-rename', 'POST', { book: CUR.slug, from, to, model: $('#writeModel') ? $('#writeModel').value : undefined });
    $('#studioModal').classList.add('hidden');
    if (r.mode === 'opened') { setWriting(true); openStream(CUR.slug); }
    toast(`AI 正在把「${from}」→「${to}」改遍全书（看日志/镜像）`);
  } catch (e) { $('#stRenameHint').textContent = '失败：' + e.message; }
  finally { $('#stAiRename').disabled = false; }
});
// 阅读页：目录收起/展开
$('#rdNavToggle') && $('#rdNavToggle').addEventListener('click', () => {
  const r = $('#reader'); if (r) r.classList.toggle('nav-collapsed');
});
$('#sdClose') && $('#sdClose').addEventListener('click', () => $('#studioModal').classList.add('hidden'));
$('#sdCancel') && $('#sdCancel').addEventListener('click', () => $('#studioModal').classList.add('hidden'));
$('#stTarget') && $('#stTarget').addEventListener('click', (e) => {
  const b = e.target.closest('.seg-btn'); if (!b) return;
  ST_TARGET = b.dataset.t;
  $('#stTarget').querySelectorAll('.seg-btn').forEach(x => x.classList.toggle('active', x === b));
  $('#stVolWrap').classList.toggle('hidden', ST_TARGET !== 'outline');
});
$('#stGo') && $('#stGo').addEventListener('click', async () => {
  if (!CUR) return;
  const ask = $('#stAsk').value.trim();
  if (ask.length < 2) { $('#sdErr').textContent = '先用一句话说说你想怎么改'; return; }
  const scope = ST_TARGET === 'outline' ? $('#stVol').value : '';
  if (ST_TARGET === 'outline' && !scope) { $('#sdErr').textContent = '先选要改哪一卷'; return; }
  $('#stGo').disabled = true; $('#sdErr').textContent = 'AI 正在改…（约 1–2 分钟，别关窗）';
  try {
    const r = await api('/api/book/revise-setting', 'POST', { book: CUR.slug, target: ST_TARGET, scope, instruction: ask, model: $('#writeModel').value });
    $('#studioModal').classList.add('hidden');
    if (r.mode === 'opened') { setWriting(true); openStream(CUR.slug); }
    toast(ST_TARGET === 'outline' ? `AI 正在按你的话改【${scope}】大纲（看下方日志/镜像）` : 'AI 正在按你的话改设定/角色（看下方日志/镜像）');
  } catch (e) { $('#sdErr').textContent = '失败：' + e.message; }
  finally { $('#stGo').disabled = false; }
});

// ---------- 🧭 本卷共创大纲（全书只有粗罗盘，逐卷共创） ----------
async function openVolPlan() {
  if (!CUR) return;
  $('#vpText').value = ''; $('#vpErr').textContent = ''; $('#vpHint').textContent = '';
  if ($('#vpDir')) $('#vpDir').value = '';
  // 探索式书：没有罗盘，本卷走向必须作者给 → 文案强调、按钮改名
  const disc = CUR.planMode === 'discovery';
  if ($('#vpDraft')) $('#vpDraft').textContent = disc ? '🤖 按我的走向拟草案' : '🤖 让 AI 拟草案';
  if ($('#vpDirLabel')) $('#vpDirLabel').textContent = disc
    ? '本卷走向（探索式·必填：这一卷你想往哪走）'
    : '本卷走向（你来定；留空则让 AI 依罗盘拟）';
  $('#vpModel').innerHTML = STATE.models.map(m => `<option value="${m.id}" ${m.available ? '' : 'disabled'}>${esc(m.name)}${m.available ? '' : '（未装）'}</option>`).join('');
  $('#vpModel').value = CUR.model || STATE.config.defaultModel;
  // 卷号：1..规划卷数；默认下一卷（当前卷+1，没写过则第1卷）
  let planned = 30, cur = 0;
  try { const d = await api('/api/book/dashboard?book=' + encodeURIComponent(CUR.slug)); planned = d.plannedVolumes || 30; cur = d.curVol || 0; } catch {}
  const n = Math.max(planned, cur + 3, 8);
  const nextVol = Math.min(cur + 1, n) || 1;
  $('#vpVol').innerHTML = Array.from({ length: n }, (_, i) => i + 1).map(v => `<option value="${v}" ${v === nextVol ? 'selected' : ''}>第 ${v} 卷${v === cur + 1 ? '（下一卷）' : v <= cur ? '（已开写）' : ''}</option>`).join('');
  $('#volPlanModal').classList.remove('hidden');
}
$('#btnVolPlan') && $('#btnVolPlan').addEventListener('click', openVolPlan);
$('#vpClose') && $('#vpClose').addEventListener('click', () => $('#volPlanModal').classList.add('hidden'));
$('#vpCancel') && $('#vpCancel').addEventListener('click', () => $('#volPlanModal').classList.add('hidden'));
$('#vpDraft') && $('#vpDraft').addEventListener('click', async () => {
  if (!CUR) return;
  const vol = parseInt($('#vpVol').value, 10) || 1;
  const direction = $('#vpDir') ? $('#vpDir').value.trim() : '';
  if (CUR.planMode === 'discovery' && !direction) { $('#vpErr').textContent = '探索式没有罗盘，请先在「本卷走向」里写一句这一卷你想往哪走'; return; }
  $('#vpDraft').disabled = true; $('#vpHint').textContent = 'AI 拟草案中…（约 1–2 分钟）';
  try {
    const r = await api('/api/book/plan-volume', 'POST', { book: CUR.slug, volume: vol, model: $('#vpModel').value, direction });
    $('#vpText').value = r.draft || '';
    $('#vpHint').textContent = '✅ 草案已出——你随便改（加减章/改走向/改钩子），满意再保存';
  } catch (e) { $('#vpErr').textContent = '拟稿失败：' + e.message; $('#vpHint').textContent = ''; }
  finally { $('#vpDraft').disabled = false; }
});
$('#vpSave') && $('#vpSave').addEventListener('click', async () => {
  if (!CUR) return;
  const vol = parseInt($('#vpVol').value, 10) || 1;
  const content = $('#vpText').value.trim();
  if (content.length < 20) { $('#vpErr').textContent = '本卷大纲太短，先让 AI 拟或自己写几句'; return; }
  const rel = 'outlines/卷' + String(vol).padStart(2, '0') + '分章大纲.md';
  $('#vpSave').disabled = true; $('#vpErr').textContent = '';
  try {
    await api('/api/book/save-file', 'POST', { book: CUR.slug, rel, content });
    $('#volPlanModal').classList.add('hidden');
    toast(`第 ${vol} 卷大纲已保存（${rel}）——现在可以写这一卷了`);
  } catch (e) { $('#vpErr').textContent = '保存失败：' + e.message; }
  finally { $('#vpSave').disabled = false; }
});

// 上传 txt → 读进样本框
$('#rsFile') && $('#rsFile').addEventListener('change', (e) => {
  const f = e.target.files && e.target.files[0]; if (!f) return;
  const rd = new FileReader();
  rd.onload = () => { $('#rsSample').value = String(rd.result || '').slice(0, 20000); $('#rsErr').textContent = '已读入文件，可点分析'; };
  rd.readAsText(f, 'utf-8');
});
$('#rsClose').addEventListener('click', () => $('#refStyleModal').classList.add('hidden'));
$('#rsCancel').addEventListener('click', () => $('#refStyleModal').classList.add('hidden'));
$('#rsAnalyze').addEventListener('click', async () => {
  const urls = $('#rsUrl').value.split('\n').map(s => s.trim()).filter(Boolean);
  const multi = $('#rsMulti') && $('#rsMulti').checked;
  const sample = $('#rsSample').value.trim();
  const fanqie = multi || urls.length > 0;
  let body;
  if (fanqie) { body = { book: CUR.slug, bookUrls: urls, multi: !!multi, profilePath: $('#rsProfile').value, model: $('#rsModel').value }; }
  else if (sample.length >= 40) { body = { sample, model: $('#rsModel').value }; }
  else { $('#rsErr').textContent = '填番茄链接(可多本)/勾选"读已打开的页"，或贴/传几百字对标正文'; return; }
  $('#rsAnalyze').disabled = true;
  $('#rsErr').textContent = fanqie ? 'Unzoo 打开番茄→截图→claude 视觉分析中…（多本更久，约 1–4 分钟，别关窗）' : 'AI 分析文风中…（约 1–3 分钟，别关窗）';
  try {
    const r = await api('/api/book/analyze-style', 'POST', body);
    $('#rsName').value = r.name || '对标文风';
    $('#rsRules').value = r.rules || '';
    $('#rsResultWrap').classList.remove('hidden');
    $('#rsSave').classList.remove('hidden');
    $('#rsErr').textContent = '✅ 分析完成，可手改文风指南后点保存';
  } catch (e) { $('#rsErr').textContent = '分析失败：' + e.message; }
  finally { $('#rsAnalyze').disabled = false; }
});
$('#rsSave').addEventListener('click', async () => {
  if (!CUR) return;
  const name = $('#rsName').value.trim() || '对标文风';
  const rules = $('#rsRules').value.trim();
  if (!rules) { $('#rsErr').textContent = '文风指南不能为空'; return; }
  $('#rsSave').disabled = true; $('#rsErr').textContent = '保存中…';
  try {
    await api('/api/book/set-style', 'POST', { book: CUR.slug, style: { name, rules } });
    await refresh();
    const nb = STATE.books.find(x => x.slug === CUR.slug); if (nb) CUR = nb;
    $('#refStyleModal').classList.add('hidden'); toast('已设为本书风格：' + name + '（下次写作自动照这个腔写）');
  } catch (e) { $('#rsErr').textContent = '保存失败：' + e.message; }
  finally { $('#rsSave').disabled = false; }
});

// ---------- 目标章节数上限 ----------
$('#wbTarget').addEventListener('change', async () => {
  if (!CUR) return;
  const n = Math.max(0, Number($('#wbTarget').value) || 0);
  try {
    await api('/api/book/set-target', 'POST', { book: CUR.slug, targetChapters: n });
    const nb = STATE.books.find(b => b.slug === CUR.slug); if (nb) nb.targetChapters = n; CUR.targetChapters = n;
    toast(n ? ('全书计划 ' + n + ' 章：写到离它一卷以内会进入收尾') : '已取消全书计划章数');
  } catch (e) { toast(e.message); }
});

// ---------- 口语密度闸（书级设置，见 src/oralgate.mjs） ----------
function fillOral(o) {
  const mode = !o ? 'off' : (o.mode || (o.minPerK > 0 ? 'fix' : 'off'));
  $('#oralMode').value = mode;
  $('#oralMin').value = o && o.minPerK ? o.minPerK : '';
  $('#oralPer').value = o && o.maxPerWord ? o.maxPerWord : '';
}
async function loadOral(slug) {
  $('#oralHint').textContent = '';
  try {
    const r = await api('/api/book/oral-suggest?book=' + encodeURIComponent(slug));
    fillOral(r.current);
    const s = r.stats || {};
    $('#oralHint').textContent = s.chapters
      ? `前文 ${s.from}–${s.to} 章：口语中位 ${s.perKMedian}/千字、25 分位 ${s.perKP25}；叙述长句中位 ${s.longMedian}%；${s.table}${s.calibrated ? '（已标定）' : '（未经朱雀标定）'}`
      : '前文太少，量不出分布';
    $('#oralGate').dataset.suggest = JSON.stringify(r.suggest || {});
    $('#oralGate').dataset.why = r.why || '';
  } catch (e) { $('#oralHint').textContent = '读取失败：' + e.message; }
}
$('#oralSuggestBtn').addEventListener('click', () => {
  let s = {}; try { s = JSON.parse($('#oralGate').dataset.suggest || '{}'); } catch {}
  if (!s.mode) { toast('还没有建议值'); return; }
  fillOral(s);
  toast('已填入建议值（还没保存）：' + ($('#oralGate').dataset.why || ''));
});
$('#oralSaveBtn').addEventListener('click', async () => {
  if (!CUR) return;
  const oral = { mode: $('#oralMode').value, minPerK: Number($('#oralMin').value), maxPerWord: Number($('#oralPer').value) };
  try {
    const r = await api('/api/book/oral-config', 'POST', { book: CUR.slug, oral });
    toast(r.oral.mode === 'off' ? '口语密度闸已关' : `口语密度闸已保存：${r.oral.mode === 'fix' ? '不达标就退回改' : '只提醒'}，门槛 ${r.oral.minPerK}/千字，每词 ≤${r.oral.maxPerWord}`);
  } catch (e) { toast(e.message); }
});

// ---------- 封面生成 ----------
const COVER_THEMES = [
  { id: 'ink', name: '水墨', tColor: '#1a1a1a', aColor: '#555', bg(c, W, H) { c.fillStyle = '#efe9dd'; c.fillRect(0, 0, W, H); const g = c.createRadialGradient(W * .5, H * .3, 20, W * .5, H * .3, W * .65); g.addColorStop(0, 'rgba(20,20,20,.12)'); g.addColorStop(1, 'rgba(20,20,20,0)'); c.fillStyle = g; c.fillRect(0, 0, W, H); c.fillStyle = '#9e2b25'; c.fillRect(W - 118, H - 118, 64, 64); c.strokeStyle = 'rgba(0,0,0,.25)'; c.lineWidth = 2; c.strokeRect(24, 24, W - 48, H - 48); } },
  { id: 'republic', name: '民国旧韵', tColor: '#e8d6a8', aColor: '#b09a6a', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#2a2018'); g.addColorStop(1, '#15100a'); c.fillStyle = g; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .28, 10, W * .5, H * .28, W * .6); r.addColorStop(0, 'rgba(224,189,134,.2)'); r.addColorStop(1, 'rgba(224,189,134,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(224,189,134,.55)'; c.lineWidth = 2; c.strokeRect(28, 28, W - 56, H - 56); } },
  { id: 'night', name: '暗夜', tColor: '#eaf0ff', aColor: '#8fa6c8', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0b1020'); g.addColorStop(1, '#1a2740'); c.fillStyle = g; c.fillRect(0, 0, W, H); c.fillStyle = 'rgba(255,255,255,.55)'; for (let i = 0; i < 50; i++) { c.fillRect(Math.random() * W, Math.random() * H * .6, 1.6, 1.6); } } },
  { id: 'gold', name: '烫金', tColor: '#e8c97a', aColor: '#b8995a', bg(c, W, H) { c.fillStyle = '#0c0c0c'; c.fillRect(0, 0, W, H); c.strokeStyle = '#b8995a'; c.lineWidth = 3; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'vermilion', name: '朱砂', tColor: '#f2e6c8', aColor: '#e7d2a4', bg(c, W, H) { c.fillStyle = '#6e1f17'; c.fillRect(0, 0, W, H); c.fillStyle = 'rgba(0,0,0,.18)'; c.fillRect(0, H * .56, W, H * .44); c.strokeStyle = 'rgba(242,230,200,.4)'; c.lineWidth = 2; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'bamboo', name: '青竹', tColor: '#e6f0e2', aColor: '#9fc0a8', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#14241c'); g.addColorStop(1, '#0c1812'); c.fillStyle = g; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(159,192,168,.4)'; c.lineWidth = 2; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'minimal', name: '简约', tColor: '#222', aColor: '#666', bg(c, W, H) { c.fillStyle = '#f5f3ee'; c.fillRect(0, 0, W, H); c.fillStyle = '#c9a26a'; c.fillRect(0, 0, W, 150); } },
  { id: 'warfire', name: '烽火', tColor: '#ffe6c0', aColor: '#e0a060', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#2a0c06'); g.addColorStop(.5, '#5a1a0a'); g.addColorStop(1, '#0e0603'); c.fillStyle = g; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .72, 10, W * .5, H * .72, W * .7); r.addColorStop(0, 'rgba(255,120,40,.35)'); r.addColorStop(1, 'rgba(255,120,40,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(255,200,140,.4)'; c.lineWidth = 2; c.strokeRect(24, 24, W - 48, H - 48); } },
  { id: 'imperial', name: '帝阙', tColor: '#f5e2a8', aColor: '#c9a24a', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#3a0e0e'); g.addColorStop(1, '#160505'); c.fillStyle = g; c.fillRect(0, 0, W, H); c.fillStyle = 'rgba(201,162,74,.10)'; for (let i = 1; i < 7; i++) c.fillRect(0, i * H / 7, W, 2); c.strokeStyle = '#c9a24a'; c.lineWidth = 3; c.strokeRect(24, 24, W - 48, H - 48); c.lineWidth = 1; c.strokeRect(34, 34, W - 68, H - 68); } },
  { id: 'bloodmoon', name: '血月', tColor: '#f0e0d0', aColor: '#cc8888', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0a0810'); g.addColorStop(1, '#1a0a12'); c.fillStyle = g; c.fillRect(0, 0, W, H); const m = c.createRadialGradient(W * .5, H * .3, 30, W * .5, H * .3, 130); m.addColorStop(0, '#a83030'); m.addColorStop(1, 'rgba(168,48,48,0)'); c.fillStyle = m; c.beginPath(); c.arc(W * .5, H * .3, 95, 0, 7); c.fill(); c.fillStyle = 'rgba(255,255,255,.4)'; for (let i = 0; i < 40; i++) c.fillRect(Math.random() * W, Math.random() * H * .55, 1.4, 1.4); } },
  { id: 'rivers', name: '山河', tColor: '#eef2f0', aColor: '#a8c0b0', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#8fb0c8'); g.addColorStop(.5, '#5a7d92'); g.addColorStop(1, '#2a3d48'); c.fillStyle = g; c.fillRect(0, 0, W, H); for (let k = 0; k < 3; k++) { c.fillStyle = `rgba(20,40,50,${.35 + k * .18})`; c.beginPath(); const y = H * (.55 + k * .13); c.moveTo(0, y); for (let x = 0; x <= W; x += 40) c.lineTo(x, y - Math.sin(x / 60 + k) * 24 - k * 8); c.lineTo(W, H); c.lineTo(0, H); c.closePath(); c.fill(); } } },
  { id: 'jianghu', name: '江湖', tColor: '#eae4d8', aColor: '#b0a890', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#20242a'); g.addColorStop(1, '#0e1013'); c.fillStyle = g; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .4, 20, W * .5, H * .4, W * .6); r.addColorStop(0, 'rgba(200,200,190,.14)'); r.addColorStop(1, 'rgba(200,200,190,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(230,225,215,.35)'; c.lineWidth = 2; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'starry', name: '星穹', tColor: '#eae6ff', aColor: '#b0a8e0', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#160a2e'); g.addColorStop(.5, '#2a1650'); g.addColorStop(1, '#0a0618'); c.fillStyle = g; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .35, 10, W * .5, H * .35, W * .7); r.addColorStop(0, 'rgba(150,110,255,.3)'); r.addColorStop(1, 'rgba(150,110,255,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); for (let i = 0; i < 70; i++) { c.globalAlpha = Math.random() * .8 + .2; c.fillStyle = '#fff'; c.fillRect(Math.random() * W, Math.random() * H, 1.6, 1.6); } c.globalAlpha = 1; } },
  { id: 'urban', name: '都市', tColor: '#eafcff', aColor: '#7fd0e0', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0a1826'); g.addColorStop(1, '#06304a'); c.fillStyle = g; c.fillRect(0, 0, W, H); for (let i = 0; i < 18; i++) { const bx = i * W / 18, bh = 40 + Math.random() * 220; c.fillStyle = 'rgba(20,60,80,.7)'; c.fillRect(bx, H - bh, W / 18 - 4, bh); } const r = c.createLinearGradient(0, H * .4, 0, H); r.addColorStop(0, 'rgba(0,200,255,0)'); r.addColorStop(1, 'rgba(0,200,255,.18)'); c.fillStyle = r; c.fillRect(0, 0, W, H); } },
  { id: 'capital', name: '资本绿', tColor: '#eef4e6', aColor: '#c8b060', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#0f2a1a'); g.addColorStop(1, '#05130d'); c.fillStyle = g; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .3, 20, W * .5, H * .3, W * .6); r.addColorStop(0, 'rgba(90,200,130,.16)'); r.addColorStop(1, 'rgba(90,200,130,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); c.globalAlpha = .06; c.fillStyle = '#c8e0b0'; c.font = 'bold 120px serif'; c.fillText('$', W * .5 - 40, H * .62); c.globalAlpha = 1; c.strokeStyle = 'rgba(200,176,96,.55)'; c.lineWidth = 2.5; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'cyber', name: '赛博霓虹', tColor: '#eaf8ff', aColor: '#ff5bb0', bg(c, W, H) { c.fillStyle = '#070912'; c.fillRect(0, 0, W, H); c.lineWidth = 2; for (let i = -2; i < 9; i++) { c.strokeStyle = i % 2 ? 'rgba(255,60,160,.5)' : 'rgba(60,200,255,.5)'; c.beginPath(); c.moveTo(0, i * 110); c.lineTo(W, i * 110 - 150); c.stroke(); } const v = c.createRadialGradient(W * .5, H * .5, 40, W * .5, H * .5, W * .85); v.addColorStop(0, 'rgba(7,9,18,0)'); v.addColorStop(1, 'rgba(7,9,18,.88)'); c.fillStyle = v; c.fillRect(0, 0, W, H); } },
  { id: 'hotgold', name: '烈日', tColor: '#3a1500', aColor: '#7a3000', bg(c, W, H) { const g = c.createLinearGradient(0, 0, 0, H); g.addColorStop(0, '#ffcf3a'); g.addColorStop(.5, '#ff8a1e'); g.addColorStop(1, '#e5401e'); c.fillStyle = g; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .26, 10, W * .5, H * .26, W * .55); r.addColorStop(0, 'rgba(255,255,220,.55)'); r.addColorStop(1, 'rgba(255,255,220,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(120,48,0,.4)'; c.lineWidth = 2.5; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'steel', name: '冷钢', tColor: '#eef2f6', aColor: '#9fb4c4', bg(c, W, H) { const g = c.createLinearGradient(0, 0, W, H); g.addColorStop(0, '#2a3742'); g.addColorStop(1, '#0d151c'); c.fillStyle = g; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(150,180,200,.12)'; c.lineWidth = 1; for (let i = 1; i < 9; i++) { c.beginPath(); c.moveTo(0, i * H / 9); c.lineTo(W, i * H / 9); c.stroke(); } c.strokeStyle = 'rgba(180,205,225,.5)'; c.lineWidth = 2; c.strokeRect(26, 26, W - 52, H - 52); } },
  { id: 'mobgold', name: '鎏金教父', tColor: '#f2d98a', aColor: '#bd9a44', bg(c, W, H) { c.fillStyle = '#080705'; c.fillRect(0, 0, W, H); const r = c.createRadialGradient(W * .5, H * .24, 8, W * .5, H * .24, W * .72); r.addColorStop(0, 'rgba(200,160,70,.26)'); r.addColorStop(1, 'rgba(200,160,70,0)'); c.fillStyle = r; c.fillRect(0, 0, W, H); c.strokeStyle = '#bd9a44'; c.lineWidth = 3; c.strokeRect(22, 22, W - 44, H - 44); c.strokeStyle = 'rgba(189,154,68,.5)'; c.lineWidth = 1; c.strokeRect(32, 32, W - 64, H - 64); } },
  { id: 'noir', name: '暗影', tColor: '#f0f0f0', aColor: '#999999', bg(c, W, H) { c.fillStyle = '#0a0a0c'; c.fillRect(0, 0, W, H); const g = c.createLinearGradient(W * .2, 0, W * .8, H); g.addColorStop(0, 'rgba(255,255,255,0)'); g.addColorStop(.5, 'rgba(255,255,255,.12)'); g.addColorStop(1, 'rgba(255,255,255,0)'); c.fillStyle = g; c.fillRect(0, 0, W, H); c.strokeStyle = 'rgba(255,255,255,.25)'; c.lineWidth = 2; c.strokeRect(26, 26, W - 52, H - 52); } },
];
function wrapCN(c, text, maxW) { const lines = []; let cur = ''; for (const ch of text) { if (c.measureText(cur + ch).width > maxW && cur) { lines.push(cur); cur = ch; } else cur += ch; } if (cur) lines.push(cur); return lines; }
let coverBgImg = null;   // 已加载的 AI 底图（HTMLImageElement）
// 把图片按 cover 方式填满 600×800（裁掉溢出），再压一层上深下浅渐变保证书名清晰
function drawAiBg(c, W, H) {
  const iw = coverBgImg.naturalWidth, ih = coverBgImg.naturalHeight;
  const s = Math.max(W / iw, H / ih), dw = iw * s, dh = ih * s;
  c.drawImage(coverBgImg, (W - dw) / 2, (H - dh) / 2, dw, dh);
  const g = c.createLinearGradient(0, 0, 0, H);
  g.addColorStop(0, 'rgba(0,0,0,.55)'); g.addColorStop(.32, 'rgba(0,0,0,.15)');
  g.addColorStop(.7, 'rgba(0,0,0,.15)'); g.addColorStop(1, 'rgba(0,0,0,.6)');
  c.fillStyle = g; c.fillRect(0, 0, W, H);
  c.strokeStyle = 'rgba(255,255,255,.35)'; c.lineWidth = 2; c.strokeRect(20, 20, W - 40, H - 40);
}
function drawCover() {
  const cv = $('#cvCanvas'); if (!cv) return; const c = cv.getContext('2d'); const W = 600, H = 800;
  const themeId = $('#cvTheme').value;
  c.clearRect(0, 0, W, H);
  // 带字成品封面（模型已把书名画进图里）不能再叠一层字——会糊成两层。
  // 所以 AI 底图这条路要看「叠字」开关：成品封面加载时自动关掉。
  if (themeId === 'ai' && coverBgImg) {
    drawAiBg(c, W, H);
    const overlay = $('#cvOverlay');
    if (overlay && !overlay.checked) return;
    return drawCoverText(c, W, H, { tColor: '#fff', aColor: '#f0e6c8' }, true);
  }
  const theme = COVER_THEMES.find(t => t.id === themeId) || COVER_THEMES[0];
  theme.bg(c, W, H);
  drawCoverText(c, W, H, theme);
}
function drawCoverText(c, W, H, theme, shadow) {
  const title = ($('#cvTitle').value || '未命名').trim();
  const author = ($('#cvAuthor').value || '').trim();
  c.textAlign = 'center'; c.textBaseline = 'middle';
  if (shadow || theme === undefined) { c.shadowColor = 'rgba(0,0,0,.85)'; c.shadowBlur = 14; c.shadowOffsetY = 3; }
  c.fillStyle = theme.tColor;
  let size = title.length <= 4 ? 100 : title.length <= 6 ? 80 : title.length <= 9 ? 62 : 50;
  c.font = `700 ${size}px "Noto Serif SC","Songti SC","SimSun",serif`;
  const lines = wrapCN(c, title, W - 120);
  let y = H * 0.30 - (lines.length - 1) * size * 0.6;
  for (const ln of lines) { c.fillText(ln, W / 2, y); y += size * 1.2; }
  if (author) { c.fillStyle = theme.aColor; c.font = `400 34px "Noto Serif SC","Songti SC",serif`; c.fillText(author, W / 2, H - 96); }
  c.shadowColor = 'transparent'; c.shadowBlur = 0; c.shadowOffsetY = 0;
}
function loadCoverBg(url) {   // 加载 AI 底图，成功后切到 AI 主题并重绘
  return new Promise((resolve, reject) => {
    const img = new Image(); img.crossOrigin = 'anonymous';
    img.onload = () => { coverBgImg = img; resolve(img); };
    img.onerror = () => reject(new Error('底图加载失败')); img.src = url;
  });
}
async function openCover() {
  if (!CUR) return;
  coverBgImg = null;
  $('#cvTitle').value = CUR.title; $('#cvAuthor').value = CUR.author || '';
  $('#cvPrompt').value = '';
  const opts = COVER_THEMES.map(t => `<option value="${t.id}">${t.name}</option>`).join('');
  $('#cvTheme').innerHTML = `<option value="ai">🎨 AI 插画</option>` + opts;
  $('#cvTheme').value = 'ink';
  $('#cvErr').textContent = ''; $('#coverModal').classList.remove('hidden');
  cvLoadChatProfiles();   // 填充 ChatGPT 账号下拉
  cvLoadGeminiProfiles(); // 填充 Gemini 账号下拉
  // 若书里已有 AI 底图，预加载并默认用它
  if (CUR.stats?.coverBg) {
    try { await loadCoverBg(`${API}/api/book/cover-bg?book=${encodeURIComponent(CUR.slug)}&t=${CUR.stats.coverBgMtime || 0}`); $('#cvTheme').value = 'ai'; } catch {}
  }
  drawCover();
}
$('#btnCover').addEventListener('click', openCover);
['cvTitle', 'cvAuthor'].forEach(id => $('#' + id).addEventListener('input', drawCover));
$('#cvTheme').addEventListener('change', drawCover);
$('#cvOverlay')?.addEventListener('change', drawCover);
$('#cvGenAI').addEventListener('click', async () => {
  if (!CUR) return;
  const btn = $('#cvGenAI'); btn.disabled = true; const old = btn.textContent; btn.textContent = '🎨 生成中…（约10-20秒）'; $('#cvErr').textContent = '';
  try {
    const r = await api('/api/book/gen-cover-bg', 'POST', { book: CUR.slug, prompt: $('#cvPrompt').value.trim() || undefined });
    await loadCoverBg(API + r.url);
    cvOverlayOn();
    $('#cvTheme').value = 'ai'; drawCover();
    if (r.prompt && !$('#cvPrompt').value.trim()) $('#cvPrompt').value = r.prompt;
    toast('AI 封面插画已生成');
  } catch (e) {
    const local = STATE.config?.image?.backend === 'local';
    $('#cvErr').textContent = '生成失败：' + e.message
      + (local ? '（本地出图：确认 ComfyUI/SD WebUI 已启动，且设置里的模型文件名与实际一致）'
               : '（Imagen：需在设置里填 Gemini key，且代理可用）');
  }
  finally { btn.disabled = false; btn.textContent = old; }
});
// ===== ChatGPT 网页版生成封面（免费·慢：后台跑 + 轮询状态）=====
async function cvLoadChatProfiles() { await cvLoadProfilesInto('#cvChatProfile', 'ChatGPT'); }
// Gemini 那一栏用同一份账号列表（都是 Unzoo 的浏览器账号），只是提示语不同。
async function cvLoadGeminiProfiles() { await cvLoadProfilesInto('#cvGemProfile', 'Gemini'); }
async function cvLoadProfilesInto(selId, siteName) {
  const sel = $(selId); if (!sel) return;
  try {
    if (!WEB_PROFILES) { const r = await api('/api/unzoo/profiles', 'POST', {}); WEB_PROFILES = r.profiles || []; }
    const remembered = (CUR && localStorage.getItem(webProfileKey(CUR.slug))) || (CUR?.publish || {}).profilePath || '';
    if (!WEB_PROFILES.length) { sel.innerHTML = '<option value="">（未检测到 Unzoo 账号，请先开浏览器并登录 ' + siteName + '）</option>'; return; }
    sel.innerHTML = WEB_PROFILES.map(p => {
      const tag = p.running ? '○运行中' : '·未启动';
      const label = p.dir && p.dir !== p.name ? `${p.name} · ${p.dir}` : p.name;
      return `<option value="${esc(p.path)}"${p.path === remembered ? ' selected' : ''}>${esc(label)}（${tag}）</option>`;
    }).join('');
  } catch (e) { sel.innerHTML = '<option value="">（取账号失败：' + esc(e.message) + '）</option>'; }
}
let cvChatPoll = null;
$('#cvGenChatGPT').addEventListener('click', async () => {
  if (!CUR) return;
  const profilePath = $('#cvChatProfile').value;
  if (!profilePath) { $('#cvErr').textContent = '请先选一个【已登录 ChatGPT】的浏览器账号'; return; }
  localStorage.setItem(webProfileKey(CUR.slug), profilePath);
  const btn = $('#cvGenChatGPT'); btn.disabled = true; const old = btn.textContent;
  $('#cvErr').textContent = '';
  const hint = $('#cvChatHint'); const hintOld = hint.textContent;
  try {
    await api('/api/book/gen-cover-chatgpt', 'POST', { book: CUR.slug, profilePath, prompt: $('#cvPrompt').value.trim() || undefined });
    btn.textContent = '🖼️ ChatGPT 生成中…（2–4 分钟）';
    if (cvChatPoll) clearInterval(cvChatPoll);
    cvChatPoll = setInterval(async () => {
      try {
        const s = await api('/api/book/gen-cover-status', 'POST', { book: CUR.slug });
        if (s.msg) hint.textContent = '⏳ ' + s.msg;
        if (s.status === 'done') {
          clearInterval(cvChatPoll); cvChatPoll = null;
          await loadCoverBg(API + s.url + '&r=' + Date.now());
          cvOverlayOn();
          $('#cvTheme').value = 'ai'; drawCover();
          if (s.prompt && !$('#cvPrompt').value.trim()) $('#cvPrompt').value = s.prompt;
          hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
          toast('ChatGPT 封面已生成');
        } else if (s.status === 'error') {
          clearInterval(cvChatPoll); cvChatPoll = null;
          $('#cvErr').textContent = 'ChatGPT 生成失败：' + (s.error || '未知');
          hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
        }
      } catch {}
    }, 6000);
  } catch (e) {
    $('#cvErr').textContent = '启动失败：' + e.message;
    hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
  }
});
// 📥 抓取封面：图已在 ChatGPT 页生成好、但自动流程超时/没拿到时，手动从当前页把图抓下来（快）。
$('#cvGrabChatGPT')?.addEventListener('click', async () => {
  if (!CUR) return;
  const profilePath = $('#cvChatProfile').value;
  if (!profilePath) { $('#cvErr').textContent = '请先选一个【已登录 ChatGPT】的浏览器账号'; return; }
  localStorage.setItem(webProfileKey(CUR.slug), profilePath);
  const btn = $('#cvGrabChatGPT'); btn.disabled = true; const old = btn.textContent;
  $('#cvErr').textContent = '';
  const hint = $('#cvChatHint'); const hintOld = hint.textContent;
  try {
    await api('/api/book/grab-cover-chatgpt', 'POST', { book: CUR.slug, profilePath });
    btn.textContent = '📥 抓取中…';
    if (cvChatPoll) clearInterval(cvChatPoll);
    cvChatPoll = setInterval(async () => {
      try {
        const s = await api('/api/book/gen-cover-status', 'POST', { book: CUR.slug });
        if (s.msg) hint.textContent = '⏳ ' + s.msg;
        if (s.status === 'done') {
          clearInterval(cvChatPoll); cvChatPoll = null;
          await loadCoverBg(API + s.url + '&r=' + Date.now());
          cvOverlayOn();
          $('#cvTheme').value = 'ai'; drawCover();
          hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
          toast('已抓取 ChatGPT 封面');
        } else if (s.status === 'error') {
          clearInterval(cvChatPoll); cvChatPoll = null;
          $('#cvErr').textContent = '抓取失败：' + (s.error || '未知');
          hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
        }
      } catch {}
    }, 2500);
  } catch (e) {
    $('#cvErr').textContent = '启动失败：' + e.message;
    hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
  }
});
// ===== Gemini 网页版生成封面（免费·快：后台跑 + 轮询状态，与 ChatGPT 那条共用 coverJobs 状态机）=====
// 生成与抓取只差一个端点和几句文案，所以做成同一个工厂，省得两份几乎一样的轮询代码各自跑偏。
let cvGemPoll = null;
// 生成/抓取【无字底图】时必须把叠字打回来——上一次生成带字成品封面会把它关掉，
// 不打回来的话这次拿到的干净底图上一个字都不会有。
function cvOverlayOn() { const ov = $('#cvOverlay'); if (ov) ov.checked = true; }
function cvGeminiRun(apiPath, btnId, runningText, doneToast) {
  return async () => {
    if (!CUR) return;
    const profilePath = $('#cvGemProfile').value;
    if (!profilePath) { $('#cvErr').textContent = '请先选一个【已登录 Gemini】的浏览器账号'; return; }
    localStorage.setItem(webProfileKey(CUR.slug), profilePath);
    const btn = $(btnId); btn.disabled = true; const old = btn.textContent;
    $('#cvErr').textContent = '';
    const hint = $('#cvGemHint'); const hintOld = hint.textContent;
    try {
      await api(apiPath, 'POST', { book: CUR.slug, profilePath, prompt: $('#cvPrompt').value.trim() || undefined });
      btn.textContent = runningText;
      if (cvGemPoll) clearInterval(cvGemPoll);
      cvGemPoll = setInterval(async () => {
        try {
          const st = await api('/api/book/gen-cover-status', 'POST', { book: CUR.slug });
          if (st.msg) hint.textContent = '⏳ ' + st.msg;
          if (st.status === 'done') {
            clearInterval(cvGemPoll); cvGemPoll = null;
            await loadCoverBg(API + st.url + '&r=' + Date.now());
            cvOverlayOn();
            $('#cvTheme').value = 'ai'; drawCover();
            if (st.prompt && !$('#cvPrompt').value.trim()) $('#cvPrompt').value = st.prompt;
            hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
            toast(doneToast);
          } else if (st.status === 'error') {
            clearInterval(cvGemPoll); cvGemPoll = null;
            $('#cvErr').textContent = 'Gemini 失败：' + (st.error || '未知');
            hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
          }
        } catch {}
      }, 5000);
    } catch (e) {
      $('#cvErr').textContent = '启动失败：' + e.message;
      hint.textContent = hintOld; btn.disabled = false; btn.textContent = old;
    }
  };
}
// 带字成品封面：模型把书名作者直接画进图里，出图后逐字校验，错了带着错处重画。
// 与下面几个「底图」按钮的区别：这个出的是成品（cover.png），不需要再叠字。
let cvTextPoll = null;
$('#cvGenWithText')?.addEventListener('click', async () => {
  if (!CUR) return;
  const engine = $('#cvTextEngine').value === 'gemini' ? 'gemini' : 'chatgpt';
  const profilePath = (engine === 'gemini' ? $('#cvGemProfile') : $('#cvChatProfile')).value;
  if (!profilePath) {
    $('#cvErr').textContent = `请先在下面选一个【已登录 ${engine === 'gemini' ? 'Gemini' : 'ChatGPT'}】的浏览器账号`;
    return;
  }
  const btn = $('#cvGenWithText'); const old = btn.textContent; btn.disabled = true;
  const hint = $('#cvTextHint'); const hintOld = hint.innerHTML;
  $('#cvErr').textContent = '';
  const restore = () => { btn.disabled = false; btn.textContent = old; hint.innerHTML = hintOld; };
  try {
    await api('/api/book/gen-cover-text', 'POST', {
      book: CUR.slug, engine, profilePath,
      title: $('#cvTitle').value.trim() || CUR.title, author: $('#cvAuthor').value.trim(),
    });
    btn.textContent = '🅰️ 生成中…（出图 + 校验，可能几分钟）';
    if (cvTextPoll) clearInterval(cvTextPoll);
    cvTextPoll = setInterval(async () => {
      try {
        const st = await api('/api/book/gen-cover-status', 'POST', { book: CUR.slug });
        if (st.msg) hint.textContent = '⏳ ' + st.msg;
        if (st.status === 'done') {
          clearInterval(cvTextPoll); cvTextPoll = null;
          await loadCoverBg(API + st.url + '&r=' + Date.now());
          $('#cvTheme').value = 'ai';
          // 成品封面：关掉叠字；退回底图：保持叠字
          const ov = $('#cvOverlay'); if (ov) ov.checked = !st.withText;
          drawCover();
          restore();
          toast(st.withText ? `带字封面已生成（第 ${st.attempts} 次校验通过）` : '字没画对，已退回无字底图，请用叠字');
        } else if (st.status === 'error') {
          clearInterval(cvTextPoll); cvTextPoll = null;
          $('#cvErr').textContent = '生成失败：' + (st.error || '未知');
          restore();
        }
      } catch {}
    }, 5000);
  } catch (e) {
    $('#cvErr').textContent = '启动失败：' + e.message;
    restore();
  }
});
$('#cvGenGemini')?.addEventListener('click', cvGeminiRun('/api/book/gen-cover-gemini', '#cvGenGemini', '✨ Gemini 生成中…', 'Gemini 封面已生成'));
$('#cvGrabGemini')?.addEventListener('click', cvGeminiRun('/api/book/grab-cover-gemini', '#cvGrabGemini', '📥 抓取中…', '已抓取 Gemini 封面'));

// ===== 更换番茄封面（把 cover.png 推到番茄；开关：全自动提交 / 停在待提交）=====
let cvFqPoll = null;
$('#cvPushFanqie')?.addEventListener('click', async () => {
  if (!CUR) return;
  const auto = $('#cvFqAuto').checked;
  if (auto && !confirm('「全自动提交」会直接改你番茄线上的封面，确定？\n（前期建议先关掉，传好后自己在浏览器点"立即修改"确认）')) return;
  const btn = $('#cvPushFanqie'); btn.disabled = true; const old = btn.textContent;
  $('#cvErr').textContent = ''; const hint = $('#cvFqHint'); const hintOld = hint.innerHTML;
  try {
    await api('/api/book/push-fanqie-cover', 'POST', { book: CUR.slug, autoSubmit: auto });
    btn.textContent = '⬆️ 推送中…';
    if (cvFqPoll) clearInterval(cvFqPoll);
    cvFqPoll = setInterval(async () => {
      try {
        const s = await api('/api/book/push-fanqie-cover-status', 'POST', { book: CUR.slug });
        if (s.msg) hint.textContent = '⏳ ' + s.msg;
        if (s.status === 'done') {
          clearInterval(cvFqPoll); cvFqPoll = null; btn.disabled = false; btn.textContent = old;
          if (s.semiManual) {
            $('#cvErr').textContent = '';
            hint.innerHTML = '⚠️ ' + esc(s.msg || '').replace(/\n/g, '<br>');
            toast('已在番茄打开「本地上传」，请到那个浏览器手动选图完成换封面');
          } else {
            hint.innerHTML = hintOld;
            toast(s.submitted ? '✅ 番茄封面已提交' : '封面已传到番茄「待提交」，请去浏览器点"立即修改"确认');
          }
        } else if (s.status === 'error') {
          clearInterval(cvFqPoll); cvFqPoll = null; btn.disabled = false; btn.textContent = old; hint.innerHTML = hintOld;
          $('#cvErr').textContent = '番茄换封面失败：' + (s.error || '未知');
        }
      } catch {}
    }, 4000);
  } catch (e) { $('#cvErr').textContent = e.message; toast('番茄换封面：' + e.message); btn.disabled = false; btn.textContent = old; }
});
$('#cvClose').addEventListener('click', () => { if (cvChatPoll) { clearInterval(cvChatPoll); cvChatPoll = null; } if (cvFqPoll) { clearInterval(cvFqPoll); cvFqPoll = null; } $('#coverModal').classList.add('hidden'); });
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#coverModal').addEventListener('click', (e) => { if (e.target === $('#coverModal')) $('#coverModal').classList.add('hidden'); });
$('#cvDownload').addEventListener('click', async () => {
  try {
    const dataUrl = $('#cvCanvas').toDataURL('image/png');
    if (IS_TAURI && CUR) {
      const r = await api('/api/book/export-cover', 'POST', { book: CUR.slug, dataUrl });
      toast('已导出到下载文件夹：' + r.path);
    } else {
      const a = document.createElement('a'); a.download = ($('#cvTitle').value || 'cover') + '_封面.png'; a.href = dataUrl; a.click();
    }
  } catch (e) { $('#cvErr').textContent = e.message; }
});
// ===== 改编视频工作台（全屏 4 步 AI 导演工作台） =====
let vidPlan = { episodes: [] }, vidBible = { visualStyle: '', narratorVoice: '', narratorEdgeVoice: '', narratorVoices: {}, characters: [] }, vidRef2V = false, vidAnimeUpscaler = false, vidKeyframes = [], vidEdgeVoices = [], vidVoicePresets = [], vidStylePresets = [], vidAudioPresets = [], vidTtsProviders = [], vidProviderVoices = {}, vidTtsStatus = { preferred: 'auto', active: 'local' }, vidEditTtsProv = '', vidVoiceSamples = [], vidCurEp = 1, vidPoll = null, vidStep = 'assets';
function vidFileUrl(rel) {
  return `${API}/api/book/video/file?book=${encodeURIComponent(CUR.slug)}&rel=${encodeURIComponent(rel)}&t=${Date.now()}`;
}
function setVidStep(step) {
  vidStep = step || 'assets';
  const map = { assets: '#vidPaneAssets', plan: '#vidPanePlan', board: '#vidPaneBoard', export: '#vidPaneExport' };
  document.querySelectorAll('.vid-step-pane').forEach((p) => p.classList.add('hidden'));
  $(map[vidStep] || '#vidPaneAssets')?.classList.remove('hidden');
  document.querySelectorAll('#vidStepTabs [data-vstep]').forEach((b) => {
    b.classList.toggle('primary', b.dataset.vstep === vidStep);
  });
}
document.querySelectorAll('#vidStepTabs [data-vstep]').forEach((b) => {
  b.addEventListener('click', () => setVidStep(b.dataset.vstep));
});

function vidEdgeVoiceOpts(sel, emptyLabel = '（沿用默认音色）') {
  const list = vidEdgeVoices.length ? vidEdgeVoices : [
    { id: 'zh-CN-YunxiNeural', label: '云希 · 沉稳男声' },
    { id: 'zh-CN-YunjianNeural', label: '云健 · 热血男声' },
    { id: 'zh-CN-XiaoxiaoNeural', label: '晓晓 · 温暖女声' },
    { id: 'zh-CN-XiaoyiNeural', label: '晓伊 · 灵动少女声' },
  ];
  return `<option value="">${esc(emptyLabel)}</option>` +
    list.map((v) => `<option value="${esc(v.id)}" ${v.id === sel ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
}

function renderVideoBible() {
  const pane = $('#vidBiblePane');
  if (!pane) return;
  const kfOpts = (sel) => '<option value="">（未绑定定妆图 · 仅文本锁外貌）</option>' +
    vidKeyframes.map((k) => `<option value="${esc(k.ref)}" ${k.ref === sel ? 'selected' : ''}>${esc(k.label)}</option>`).join('');
  const chars = vidBible.characters || [];
  const stylePresets = vidStylePresets.length ? vidStylePresets : [
    { id: 'anime_2d_cel', label: '✒️ 2D 精品赛璐璐暗黑番剧（推荐）', prompt: 'High-budget 2D cel-shaded dark noir seinen Chinese anime series style, razor-sharp fine black ink linework, crisp flat two-tone cel shading, realistic adult anime proportions, dramatic warm amber lantern rim light vs cold midnight-blue shadows, no 3D blur, no painterly smudge, no live-action photorealism' },
    { id: 'anime_25d', label: '🎨 国风电影厚涂 2.5D 动画', prompt: 'High-budget 2.5D Chinese donghua animated feature film style, rich painterly brushwork, subtle crisp ink outlines, dramatic warm lantern rim lighting vs cold atmospheric shadows, expressive stylized anime characters, cinematic depth of field, no live-action photorealism' },
    { id: 'donghua_3d', label: '🧊 3D 电影级国漫 CG', prompt: 'High-end 3D Chinese donghua CG animated film style, Unreal Engine 5 cinematic stylized rendering, detailed cloth physics, volumetric atmospheric lighting, refined stylized Asian CG faces' },
    { id: 'live_action', label: '🎬 电影写实真人', prompt: 'Cinematic Chinese period drama, realistic 35mm film grain, natural moody lighting, authentic textures' },
  ];
  const curStyle = (vidBible.visualStyle || '').trim();
  const hasVoicePack = vidVoiceSamples.filter((v) => v.preset).length >= 6;
  const activeProv = vidEditTtsProv || (vidTtsStatus.active && vidTtsStatus.active !== 'local' ? vidTtsStatus.active : 'minimax');
  const cloudVoices = vidProviderVoices[activeProv] || [];
  const provVoiceOpts = (sel) => '<option value="">（按角色声线自动匹配内置 CV）</option>' +
    cloudVoices.map((v) => `<option value="${esc(v.id)}" ${v.id === sel ? 'selected' : ''}>${esc(v.label)}</option>`).join('');
  const ttsBadges = [
    vidTtsStatus.minimax ? '✅MiniMax' : '',
    vidTtsStatus.dashscope ? '✅阿里Qwen' : '',
    vidTtsStatus.doubao ? '✅豆包' : '',
  ].filter(Boolean).join(' · ') || '当前走本机免费 IndexTTS2（可在「设置」配置云端 CV Key）';
  const narrCloudVoice = (vidBible.narratorVoices && vidBible.narratorVoices[activeProv]) || '';
  pane.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:10px">
      <div style="font-size:13px;opacity:.9">
        <b>① 全书画风与角色定妆库</b> · ${vidRef2V ? '✅ 已装 ref2va' : '⏳ I2V 模式'} · ${hasVoicePack ? `🎙 本地音色库(${vidVoiceSamples.length})` : '🎙 可装本地音色库'} · ${ttsBadges}
      </div>
      <div class="btn-row" style="gap:6px;flex-wrap:wrap">
        <button class="btn" id="vidInstallVoicePackBtn" title="安装 IndexTTS2 官方 8 种真人配音样本到本机全局音色库">${hasVoicePack ? '🔄 刷新本地音色库' : '🎙 安装本地音色库'}</button>
        <button class="btn" id="vidBibleExtract">✨ AI 提取并分化外貌</button>
        <button class="btn" id="vidAddCharBtn">➕ 新增角色</button>
        <button class="btn primary" id="vidBibleSave">💾 保存定妆库</button>
        <button class="btn" id="vidToPlanBtn">下一步：分集剧本 →</button>
      </div>
    </div>
    <div style="margin-bottom:10px;padding:10px;border:1px solid var(--border,#2c2a3a);border-radius:8px;background:rgba(125,139,255,.05)">
      <div style="font-size:12px;margin-bottom:6px;opacity:.9"><b>一键画风预设</b>（推荐 2D 精品赛璐璐暗黑番剧：线条极锐利、搭 1080P 动画 AI 超分接近蓝光番剧）</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap;margin-bottom:8px">
        ${stylePresets.map((sp) => {
          const active = curStyle && curStyle.toLowerCase().includes(sp.prompt.slice(0, 28).toLowerCase());
          return `<button type="button" class="btn tiny ${active ? 'primary' : ''} vid-style-preset" data-prompt="${esc(sp.prompt)}">${esc(sp.label)}</button>`;
        }).join('')}
      </div>
      <label class="field" style="margin:0"><span style="font-size:11px;opacity:.8">全书画风前缀（English visualStyle，每镜、定妆照与关键帧自动注入并锁画风）</span>
        <input id="vidVisualStyle" value="${esc(curStyle || stylePresets[0].prompt)}" placeholder="选择上方预设或自定义英文画风" />
      </label>
    </div>
    <div style="margin-bottom:10px;padding:10px;border:1px solid var(--border,#2c2a3a);border-radius:8px;display:flex;flex-direction:column;gap:8px">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
        <div style="font-size:12px"><b>🎙 配音引擎与音色自选</b>（为下方旁白和每个角色选择当前引擎的 CV 音色，切引擎不丢原配置）</div>
        <select id="vidEditTtsProvSel" style="font-size:12px">
          <option value="minimax" ${activeProv === 'minimax' ? 'selected' : ''}>🎭 MiniMax 海螺语音（演技最强 · ¥2-3.5/万字）${vidTtsStatus.minimax ? ' ✅' : ' (未配Key)'}</option>
          <option value="dashscope" ${activeProv === 'dashscope' ? 'selected' : ''}>💰 阿里云 Qwen-TTS（最便宜 · ¥0.8/万字）${vidTtsStatus.dashscope ? ' ✅' : ' (未配Key)'}</option>
          <option value="doubao" ${activeProv === 'doubao' ? 'selected' : ''}>🔥 火山豆包语音（抖音网感 · ¥5/万字）${vidTtsStatus.doubao ? ' ✅' : ' (未配Key)'}</option>
          <option value="local" ${activeProv === 'local' ? 'selected' : ''}>🖥️ 本机 IndexTTS2（免费离线）</option>
        </select>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:10px">
        <label class="field" style="margin:0"><span style="font-size:12px">旁白 · 云端 CV 音色（${esc(activeProv)}）</span>
          <div style="display:flex;gap:6px;align-items:center">
            ${cloudVoices.length ? `<select id="vidNarratorCloudSel" style="flex:1;font-size:11px">${provVoiceOpts(narrCloudVoice)}</select>` : ''}
            <input id="vidNarratorCloudCustom" value="${esc(narrCloudVoice)}" placeholder="${cloudVoices.length ? '或手填自定义 voice_id' : '本机模式使用右侧参考音频'}" style="width:130px;font-size:11px" />
          </div>
        </label>
        <label class="field" style="margin:0"><span style="font-size:12px">旁白 · 本机参考音色（IndexTTS2 .wav/.mp3）</span>
          <div style="display:flex;gap:6px;align-items:center">
            <input id="vidNarratorVoice" value="${esc(vidBible.narratorVoice || '')}" placeholder="留空自动用音色库 narrator.wav" style="flex:1;font-size:11px" />
            <button type="button" class="btn tiny" id="vidPreviewNarrVoice" title="用当前选定引擎试听旁白">▶ 试听</button>
            <label class="btn tiny" style="cursor:pointer;margin:0">📤<input id="vidUploadNarrVoice" type="file" accept="audio/*" hidden /></label>
          </div>
        </label>
        <label class="field" style="margin:0"><span style="font-size:12px">备用 Edge-TTS 旁白音色</span>
          <select id="vidNarratorEdge">${vidEdgeVoiceOpts(vidBible.narratorEdgeVoice || '', '云希 · 沉稳男声（系统默认）')}</select>
        </label>
      </div>
    </div>
    <audio id="vidVoicePreviewAudio" controls style="display:none;width:100%;height:34px;margin-bottom:10px"></audio>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(320px,1fr));gap:10px">
    ${chars.length ? chars.map((c, i) => {
      const refUrl = c.refImageRef ? (vidKeyframes.find((k) => k.ref === c.refImageRef)?.url || vidFileUrl(c.refImageRef)) : '';
      return `<div class="vid-cast-row" data-idx="${i}" style="border:1px solid var(--border,#2c2a3a);border-radius:8px;padding:10px;display:flex;flex-direction:column;gap:6px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
          <div style="display:flex;gap:6px;align-items:center;flex:1;min-width:140px">
            <input class="vid-cast-name" value="${esc(c.name || '')}" placeholder="角色名" style="width:96px;font-weight:600;font-size:12px" />
            <input class="vid-cast-role" value="${esc(c.role || '')}" placeholder="身份/定位" style="flex:1;min-width:60px;font-size:11px" />
          </div>
          <div style="display:flex;gap:4px">
            <button class="btn tiny vid-gen-portrait" data-idx="${i}">🎨 AI定妆照</button>
            <label class="btn tiny" style="cursor:pointer;margin:0" title="本地上传定妆照">📤<input class="vid-upload-portrait" type="file" accept="image/png,image/jpeg,image/webp" hidden /></label>
            <button class="btn tiny ghost vid-del-char" data-idx="${i}" title="删除角色">🗑</button>
          </div>
        </div>
        ${refUrl ? `<img src="${esc(refUrl)}" style="width:100%;max-height:180px;object-fit:cover;border-radius:6px;background:#111" />` : ''}
        <select class="vid-cast-ref" style="font-size:11px">${kfOpts(c.refImageRef || '')}</select>
        <textarea class="vid-cast-look" rows="3" placeholder="固定英文外貌卡（年龄、五官、发型、固定服饰颜色；严禁写手持道具）" style="width:100%;font-size:11px">${esc(c.lookPrompt || '')}</textarea>
        <div style="display:flex;gap:6px;align-items:center">
          <select class="vid-cast-vpreset" style="width:130px;font-size:11px" title="角色声线类型（用于自动配对音色与 H3 原生发声）">
            <option value="">自动声线类型</option>
            ${(vidVoicePresets.length ? vidVoicePresets : [
              { id: 'young_male', label: '沉稳青年男声' },
              { id: 'young_female', label: '清冷/温柔女声' },
              { id: 'elder_male', label: '沧桑老年男声' },
              { id: 'rough_male', label: '粗犷硬汉/悍匪' },
              { id: 'cold_male', label: '阴冷反派男声' },
            ]).map((vp) => `<option value="${esc(vp.id)}" ${vp.id === c.voicePreset ? 'selected' : ''}>${esc(vp.label)}</option>`).join('')}
          </select>
          <input class="vid-cast-vdesc" value="${esc(c.voiceDesc || '')}" placeholder="H3 原生说话声线描述（英文，如 clear young female voice）" style="flex:1;font-size:11px" />
        </div>
        ${cloudVoices.length ? `<div style="display:flex;gap:6px;align-items:center">
          <select class="vid-cast-cloud-sel" style="flex:1;font-size:11px" title="为该角色自选 ${esc(activeProv)} 云端 CV 音色">${provVoiceOpts((c.ttsVoices && c.ttsVoices[activeProv]) || '')}</select>
          <input class="vid-cast-cloud-custom" value="${esc((c.ttsVoices && c.ttsVoices[activeProv]) || '')}" placeholder="或自定义 voice_id" style="width:118px;font-size:11px" />
        </div>` : ''}
        <select class="vid-cast-edge" style="font-size:11px">${vidEdgeVoiceOpts(c.edgeVoice || '', 'Edge-TTS 音色（沿用预设）')}</select>
        ${vidVoiceSamples.length ? `<select class="vid-cast-vsample" style="font-size:11px" title="从本机/本书音色库一键选定参考音频">
          <option value="">🎙 从音色库快速选取参考音频…</option>
          ${vidVoiceSamples.map((vs) => `<option value="${esc(vs.path)}" ${vs.path === c.voiceRefAudio ? 'selected' : ''}>${esc(vs.label)}</option>`).join('')}
        </select>` : ''}
        <div style="display:flex;gap:6px;align-items:center">
          <input class="vid-cast-voice" value="${esc(c.voiceRefAudio || '')}" placeholder="留空按声线类型自动匹配真人音色库，或上传 .wav" style="flex:1;font-size:11px" />
          <button type="button" class="btn tiny vid-preview-char-voice" title="试听该角色的 IndexTTS2 真人配音">▶ 试听</button>
          <label class="btn tiny" style="cursor:pointer;margin:0" title="上传角色参考音色">🎙<input class="vid-upload-voice" type="file" accept="audio/*" hidden /></label>
        </div>
      </div>`;
    }).join('') : '<div class="modal-hint">点「✨ AI 提取并分化外貌」自动生成角色外貌卡，或点「➕ 新增角色」手动添加。</div>'}
    </div>
  `;
  const collectCast = () => [...pane.querySelectorAll('.vid-cast-row')].map((row) => {
    const i = Number(row.dataset.idx);
    const base = vidBible.characters[i] || {};
    const prevVoices = (base.ttsVoices && typeof base.ttsVoices === 'object') ? { ...base.ttsVoices } : {};
    const customVoiceEl = row.querySelector('.vid-cast-cloud-custom');
    const selVoiceEl = row.querySelector('.vid-cast-cloud-sel');
    if (activeProv && activeProv !== 'local' && (customVoiceEl || selVoiceEl)) {
      prevVoices[activeProv] = (customVoiceEl?.value.trim() || selVoiceEl?.value || '');
    }
    return {
      ...base,
      name: row.querySelector('.vid-cast-name')?.value.trim() || base.name || '',
      role: row.querySelector('.vid-cast-role')?.value.trim() || '',
      lookPrompt: row.querySelector('.vid-cast-look')?.value || '',
      refImageRef: row.querySelector('.vid-cast-ref')?.value || '',
      voicePreset: row.querySelector('.vid-cast-vpreset')?.value || '',
      voiceDesc: row.querySelector('.vid-cast-vdesc')?.value.trim() || '',
      edgeVoice: row.querySelector('.vid-cast-edge')?.value || '',
      voiceRefAudio: row.querySelector('.vid-cast-voice')?.value.trim() || '',
      ttsVoices: prevVoices,
    };
  }).filter((c) => c.name);
  pane.querySelectorAll('.vid-cast-cloud-sel').forEach((sel) => {
    sel.addEventListener('change', () => {
      const inp = sel.closest('.vid-cast-row')?.querySelector('.vid-cast-cloud-custom');
      if (inp) inp.value = sel.value || '';
    });
  });
  $('#vidNarratorCloudSel')?.addEventListener('change', (ev) => {
    const inp = $('#vidNarratorCloudCustom');
    if (inp) inp.value = ev.target.value || '';
  });
  pane.querySelectorAll('.vid-cast-vsample').forEach((sel) => {
    sel.addEventListener('change', () => {
      const row = sel.closest('.vid-cast-row');
      const vInp = row?.querySelector('.vid-cast-voice');
      if (vInp && sel.value) vInp.value = sel.value;
    });
  });
  const saveBibleNow = async (charactersOverride) => {
    const characters = charactersOverride || collectCast();
    const narratorVoices = { ...(vidBible.narratorVoices || {}) };
    if (activeProv && activeProv !== 'local') {
      narratorVoices[activeProv] = ($('#vidNarratorCloudCustom')?.value.trim() || $('#vidNarratorCloudSel')?.value || '');
    }
    const r = await api('/api/book/video/bible/save', 'POST', {
      book: CUR.slug,
      visualStyle: $('#vidVisualStyle')?.value || '',
      narratorVoice: $('#vidNarratorVoice')?.value.trim() || '',
      narratorEdgeVoice: $('#vidNarratorEdge')?.value || '',
      narratorVoices,
      characters,
    });
    vidBible = r.bible || { visualStyle: '', narratorVoice: '', narratorEdgeVoice: '', narratorVoices, characters };
    return vidBible;
  };
  $('#vidEditTtsProvSel')?.addEventListener('change', async (ev) => {
    try { await saveBibleNow(); } catch {}
    vidEditTtsProv = ev.target.value || '';
    renderVideoBible();
  });
  pane.querySelectorAll('.vid-style-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const inp = $('#vidVisualStyle');
      if (inp) inp.value = btn.dataset.prompt || '';
      pane.querySelectorAll('.vid-style-preset').forEach((b) => b.classList.toggle('primary', b === btn));
      toast('已切换画风预设（点「💾 保存定妆库」生效）');
    });
  });
  const playVoicePreview = async ({ speaker, refAudio, edgeVoice, voiceId, ttsProvider, emotion, text }) => {
    $('#vidErr').textContent = '';
    const prov = ttsProvider || (activeProv && (activeProv === 'local' || vidTtsStatus[activeProv]) ? activeProv : 'auto');
    $('#vidStatus').textContent = `⏳ 正在用「${prov}」合成「${speaker === 'narrator' ? '旁白' : speaker}」试听配音…`;
    try {
      const r = await api('/api/book/video/voice/preview', 'POST', {
        book: CUR.slug, speaker, refAudio, edgeVoice, voiceId, ttsProvider: prov, emotion, text,
      });
      const aud = $('#vidVoicePreviewAudio');
      if (aud && r.url) {
        aud.src = `${API}${r.url}&t=${Date.now()}`;
        aud.style.display = 'block';
        aud.play().catch(() => {});
      }
      $('#vidStatus').textContent = `✅ 试听就绪（${r.speaker} · ${r.provider}${r.voice ? ' / ' + r.voice : ''} · ${(r.duration || 0).toFixed(1)}s）`;
    } catch (e) {
      $('#vidErr').textContent = e.message;
      $('#vidStatus').textContent = '';
    }
  };
  $('#vidInstallVoicePackBtn')?.addEventListener('click', async () => {
    $('#vidErr').textContent = '';
    $('#vidStatus').textContent = '⏳ 正在安装 IndexTTS2 官方 8 种真人角色音色库…';
    try {
      const r = await api('/api/book/video/voices/install-pack', 'POST', { book: CUR.slug });
      vidVoiceSamples = r.voiceSamples || [];
      $('#vidStatus').textContent = `✅ 真人音色库已就绪（已安装 ${r.installed?.length || 0} 种声线到 ${r.destDir || '~/.storyalter/voices'}）`;
      toast(`已安装 ${r.installed?.length || 0} 种真人声线`);
      renderVideoBible();
    } catch (e) {
      $('#vidErr').textContent = e.message;
      $('#vidStatus').textContent = '';
    }
  });
  $('#vidPreviewNarrVoice')?.addEventListener('click', async () => {
    try { await saveBibleNow(); } catch {}
    await playVoicePreview({
      speaker: 'narrator',
      refAudio: $('#vidNarratorVoice')?.value.trim() || '',
      edgeVoice: $('#vidNarratorEdge')?.value || '',
      voiceId: $('#vidNarratorCloudCustom')?.value.trim() || $('#vidNarratorCloudSel')?.value || '',
      ttsProvider: activeProv,
      text: '子夜大雪纷飞，一盏孤灯照亮半条旧巷。',
    });
  });
  pane.querySelectorAll('.vid-preview-char-voice').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.vid-cast-row');
      const name = row?.querySelector('.vid-cast-name')?.value.trim() || '角色';
      try { await saveBibleNow(); } catch {}
      await playVoicePreview({
        speaker: name,
        refAudio: row?.querySelector('.vid-cast-voice')?.value.trim() || '',
        edgeVoice: row?.querySelector('.vid-cast-edge')?.value || '',
        voiceId: row?.querySelector('.vid-cast-cloud-custom')?.value.trim() || row?.querySelector('.vid-cast-cloud-sel')?.value || '',
        ttsProvider: activeProv,
        text: `我是${name}。今夜风雪太大，有话进屋慢慢说。`,
      });
    });
  });
  $('#vidBibleExtract')?.addEventListener('click', () => startVidJob('/api/book/video/bible/extract', { book: CUR.slug }));
  $('#vidToPlanBtn')?.addEventListener('click', () => setVidStep('plan'));
  $('#vidAddCharBtn')?.addEventListener('click', () => {
    const list = collectCast();
    list.push({ name: `新角色${list.length + 1}`, role: '配角', lookPrompt: '', refImageRef: '', edgeVoice: '', voiceRefAudio: '' });
    vidBible = {
      ...vidBible,
      visualStyle: $('#vidVisualStyle')?.value || vidBible.visualStyle || '',
      narratorVoice: $('#vidNarratorVoice')?.value.trim() || '',
      narratorEdgeVoice: $('#vidNarratorEdge')?.value || '',
      characters: list,
    };
    renderVideoBible();
  });
  $('#vidUploadNarrVoice')?.addEventListener('change', (ev) => {
    const f = ev.target.files?.[0];
    if (!f || !CUR) return;
    const rd = new FileReader();
    rd.onload = async () => {
      try {
        const r = await api('/api/book/video/bible/upload-voice', 'POST', { book: CUR.slug, filename: f.name, dataUrl: rd.result });
        if ($('#vidNarratorVoice')) $('#vidNarratorVoice').value = r.path || '';
        await saveBibleNow();
        toast('旁白参考音色已上传并保存');
      } catch (e) { $('#vidErr').textContent = e.message; }
    };
    rd.readAsDataURL(f);
    ev.target.value = '';
  });
  pane.querySelectorAll('.vid-del-char').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const idx = Number(btn.dataset.idx);
      const list = collectCast().filter((_, i) => i !== idx);
      try {
        await saveBibleNow(list);
        toast('已删除角色');
        renderVideoBible();
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
  });
  pane.querySelectorAll('.vid-upload-portrait').forEach((inp) => {
    inp.addEventListener('change', (ev) => {
      const f = ev.target.files?.[0];
      const row = inp.closest('.vid-cast-row');
      if (!f || !row || !CUR) return;
      const rd = new FileReader();
      rd.onload = async () => {
        try {
          const r = await api('/api/book/video/upload-keyframe', 'POST', { book: CUR.slug, filename: f.name, dataUrl: rd.result });
          const sel = row.querySelector('.vid-cast-ref');
          if (sel) {
            const opt = document.createElement('option');
            opt.value = r.ref; opt.textContent = r.ref; opt.selected = true;
            sel.appendChild(opt);
          }
          await saveBibleNow();
          toast('定妆照已上传并绑定');
          await refreshVideoPlan();
        } catch (e) { $('#vidErr').textContent = e.message; }
      };
      rd.readAsDataURL(f);
      ev.target.value = '';
    });
  });
  pane.querySelectorAll('.vid-upload-voice').forEach((inp) => {
    inp.addEventListener('change', (ev) => {
      const f = ev.target.files?.[0];
      const row = inp.closest('.vid-cast-row');
      if (!f || !row || !CUR) return;
      const rd = new FileReader();
      rd.onload = async () => {
        try {
          const r = await api('/api/book/video/bible/upload-voice', 'POST', { book: CUR.slug, filename: f.name, dataUrl: rd.result });
          const vInp = row.querySelector('.vid-cast-voice');
          if (vInp) vInp.value = r.path || '';
          await saveBibleNow();
          toast('角色音色已上传并保存');
        } catch (e) { $('#vidErr').textContent = e.message; }
      };
      rd.readAsDataURL(f);
      ev.target.value = '';
    });
  });
  pane.querySelectorAll('.vid-gen-portrait').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const row = btn.closest('.vid-cast-row');
      const name = row?.querySelector('.vid-cast-name')?.value.trim() || '';
      const lookPrompt = row?.querySelector('.vid-cast-look')?.value || '';
      if (!name) { $('#vidErr').textContent = '请先填写角色名'; return; }
      try { await saveBibleNow(); } catch {}
      await startVidJob('/api/book/video/bible/gen-portrait', {
        book: CUR.slug,
        characterName: name,
        visualStyle: $('#vidVisualStyle')?.value || '',
        lookPrompt,
      });
    });
  });
  $('#vidBibleSave')?.addEventListener('click', async () => {
    try {
      await saveBibleNow();
      toast('角色定妆库已保存');
      renderVideoBible();
    } catch (e) { $('#vidErr').textContent = e.message; }
  });
}

function renderVideoModal() {
  const eps = vidPlan.episodes || [];
  const epBox = $('#vidEpList'), shotBox = $('#vidShotPane'), expBox = $('#vidExportPane');
  if (!eps.length) {
    epBox.innerHTML = '<div class="modal-hint" style="padding:12px">还没有分集。点击上方「✨ AI 分集规划」开始（少章书自动用正文，长篇自动补齐摘要）。</div>';
    shotBox.innerHTML = '<div class="modal-hint">请先在「② 分集剧本」生成分集。</div>';
    if (expBox) expBox.innerHTML = '<div class="modal-hint">请先完成分集与分镜渲染。</div>';
    return;
  }
  if (!eps.find((e) => e.index === vidCurEp)) vidCurEp = eps[0].index;
  epBox.innerHTML = eps.map((e) => {
    const active = e.index === vidCurEp;
    const stale = e.staleChapters?.length ? `<span style="color:#ff9f43;font-size:11px"> · ⚠第${e.staleChapters.join(',')}章已改</span>` : '';
    const done = e.outputRel ? ' · ✅成片' : (e.shots?.length ? ` · ${e.shots.length}镜` : '');
    return `<div class="vid-ep-item" data-ep="${e.index}" style="padding:12px;border-radius:8px;border:1px solid ${active ? '#7D8BFF' : 'var(--border,#2c2a3a)'};background:${active ? 'rgba(125,139,255,.1)' : 'transparent'};display:flex;flex-direction:column;justify-content:space-between;gap:8px">
      <div>
        <div style="font-weight:600;font-size:14px">${e.kind === 'trailer' ? '🎞️ 预告' : `第${e.index}集`} · ${esc(e.title)}</div>
        <div style="font-size:12px;opacity:.75;margin-top:3px">第${e.fromChapter}–${e.toChapter}章 · 约${e.targetSeconds || 90}s${done}${stale}</div>
        ${e.logline ? `<div style="font-size:12px;opacity:.85;margin-top:6px;line-height:1.45">${esc(e.logline)}</div>` : ''}
      </div>
      <div class="btn-row" style="justify-content:flex-end">
        <button class="btn tiny primary vid-enter-ep" data-ep="${e.index}">进入分镜画板 →</button>
      </div>
    </div>`;
  }).join('');
  epBox.querySelectorAll('.vid-enter-ep').forEach((btn) => {
    btn.addEventListener('click', () => { vidCurEp = Number(btn.dataset.ep); renderVideoModal(); setVidStep('board'); });
  });

  const ep = eps.find((e) => e.index === vidCurEp);
  const kfOpts = (sel) => (vidKeyframes.length
    ? '<option value="">（默认底图 / 同场接力）</option>' + vidKeyframes.map((k) => `<option value="${esc(k.ref)}" ${k.ref === sel ? 'selected' : ''}>${esc(k.label)}</option>`).join('')
    : '<option value="">（先 AI 生关键帧或上传）</option>');
  const speakerOpts = (sel, shotChars = []) => {
    const names = [...new Set([...(vidBible.characters || []).map((c) => c.name), ...(shotChars || [])].filter(Boolean))];
    if (sel && sel !== 'narrator' && !names.includes(sel)) names.push(sel);
    return `<option value="narrator" ${!sel || sel === 'narrator' ? 'selected' : ''}>旁白 (narrator)</option>` +
      names.map((n) => `<option value="${esc(n)}" ${n === sel ? 'selected' : ''}>${esc(n)}</option>`).join('');
  };
  const shots = ep.shots || [];
  const totalSec = shots.reduce((a, s) => a + (Number(s.render?.duration) || Number(s.seconds) || 5), 0);
  const epSelectHtml = `<select id="vidBoardEpSel" style="max-width:260px">${eps.map((e) => `<option value="${e.index}" ${e.index === ep.index ? 'selected' : ''}>${e.kind === 'trailer' ? '预告' : `第${e.index}集`} · ${esc(e.title)}</option>`).join('')}</select>`;
  shotBox.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px;padding:10px 12px;border:1px solid var(--border,#2c2a3a);border-radius:10px">
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
        ${epSelectHtml}
        <span style="font-size:12px;opacity:.75">第${ep.fromChapter}–${ep.toChapter}章 · ${shots.length} 镜 · 约 ${Math.round(totalSec)}s</span>
        ${ep.staleChapters?.length ? `<span style="color:#ff9f43;font-size:12px">⚠ 原文第${ep.staleChapters.join(',')}章已更新</span>` : ''}
      </div>
      <div class="btn-row" style="gap:6px;flex-wrap:wrap">
        <select id="vidDialogueMode" style="font-size:12px" title="分镜叙事风格">
          <option value="drama" ${(ep.dialogueMode || 'drama') === 'drama' ? 'selected' : ''}>🎬 纯影视对白（去解说旁白）</option>
          <option value="narration" ${ep.dialogueMode === 'narration' ? 'selected' : ''}>📖 漫剧旁白解说</option>
        </select>
        <select id="vidRenderQuality" style="font-size:12px" title="单镜原生渲染分辨率">
          <option value="hd" ${(ep.quality || 'hd') === 'hd' ? 'selected' : ''}>🔥 高清 544×960（推荐 2D 番剧）</option>
          <option value="standard" ${ep.quality === 'standard' ? 'selected' : ''}>⚡ 标准 416×736（速度快）</option>
        </select>
        <select id="vidVoiceMode" style="font-size:12px" title="人物发声方案">
          <option value="tts" ${(ep.voiceMode || 'tts') === 'tts' ? 'selected' : ''}>🎤 影院级多角色配音（IndexTTS2 真人库+混音，推荐）</option>
          <option value="native" ${ep.voiceMode === 'native' ? 'selected' : ''}>👄 H3 原生对口型直出（自动人声增强）</option>
        </select>
        <button class="btn" id="vidGenSbBtn">📝 ${shots.length ? '重出分镜' : '生成分镜'}</button>
        <button class="btn" id="vidAddShotBtn">➕ 新增镜头</button>
        <button class="btn" id="vidUploadKfTrigger">📤 上传关键帧</button>
        ${shots.length ? '<button class="btn" id="vidGenAllKfBtn">🎨 一键生全部关键帧</button>' : ''}
        ${shots.length ? '<button class="btn" id="vidQaAllBtn" title="检查穿帮/时代错误/动作过载/视觉审片">🛡 常识质检本集</button>' : ''}
        ${shots.length ? '<button class="btn primary" id="vidRenderAllBtn">🎥 渲染本集所有镜头</button>' : ''}
        ${shots.length && shots.every((s) => s.render?.fileRel) ? '<button class="btn primary" id="vidToExportBtn">下一步：合成与交付 →</button>' : ''}
      </div>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(360px,1fr));gap:12px">
    ${shots.length ? shots.map((s) => {
      const kfUrl = s.keyframeRef ? (vidKeyframes.find((k) => k.ref === s.keyframeRef)?.url || vidFileUrl(s.keyframeRef)) : '';
      const seedVal = s.seed || (1000 + ep.index * 100 + s.index);
      const qaRels = Array.isArray(s.render?.qaFrameRels) ? s.render.qaFrameRels : [];
      return `<div class="vid-shot" data-shot="${s.index}" style="border:1px solid var(--border,#2c2a3a);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap">
          <div style="font-size:13px;font-weight:600">第 ${s.index} 镜 · ${esc(s.scene || '')} ${s.characters?.length ? '· ' + esc(s.characters.join('、')) : ''}</div>
          <div style="display:flex;align-items:center;gap:4px">
            <input class="vid-sec" type="number" min="5" max="15" value="${s.seconds || 5}" style="width:46px;font-size:12px" title="秒数 (5–15)" />s
            <input class="vid-seed" type="number" value="${seedVal}" style="width:66px;font-size:11px" title="随机种子 (seed)" />
            <button class="btn tiny vid-save">保存</button>
            <button class="btn tiny ghost vid-del-shot" title="删除此镜">🗑</button>
          </div>
        </div>
        ${kfUrl ? `<img src="${esc(kfUrl)}" style="width:100%;max-height:200px;object-fit:cover;border-radius:6px;background:#111" />` : '<div style="height:82px;border:1px dashed var(--border,#2c2a3a);border-radius:6px;display:flex;align-items:center;justify-content:center;font-size:12px;opacity:.6">暂无关键帧（可点 AI 生关键帧、上传，或同场戏自动接力）</div>'}
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
          <select class="vid-kf" style="flex:1;min-width:110px;font-size:11px">${kfOpts(s.keyframeRef || '')}</select>
          <button class="btn tiny vid-gen-kf">🎨 AI关键帧</button>
          <button class="btn tiny vid-qa-shot" title="检查分镜与关键帧/抽帧现实常识">🛡 质检</button>
          <button class="btn tiny primary vid-render" title="${s.keyframeRef && s.keyframeRef !== 'cover_bg' ? '已绑定关键帧：默认走 Keyframe-First I2V 保持构图稳定' : '无专属关键帧：走多角色定妆照 Ref2V'}">${s.render?.fileRel ? '🎥 重渲' : '🎥 渲染'}</button>
          ${s.render?.fileRel ? '<button class="btn tiny vid-reroll" title="更换随机种子重新渲染">🎲 换种重渲</button>' : ''}
        </div>
        ${s.qa ? `<div style="font-size:11px;padding:6px 8px;border-radius:6px;background:${s.qa.ok ? 'rgba(31,209,178,.08)' : 'rgba(255,159,67,.12)'};border:1px solid ${s.qa.ok ? 'rgba(31,209,178,.3)' : 'rgba(255,159,67,.4)'}">
          <div><b>${s.qa.ok ? '✅ 常识质检通过' : '⚠️ 发现穿帮/常识风险'}</b>（${s.qa.score ?? '-'}分${s.qa.visionChecked ? ' · 含VLM视觉审片' : ' · 规则防呆'}）</div>
          ${(s.qa.issues || []).length ? `<ul style="margin:4px 0 0 16px;padding:0;line-height:1.45">${s.qa.issues.map((it) => `<li>${esc(it.msg || it)}</li>`).join('')}</ul>` : ''}
        </div>` : ''}
        <div style="font-size:12px;opacity:.85">动作：${esc(s.action || '')}</div>
        <div style="display:flex;gap:6px;align-items:center">
          <span style="font-size:11px;opacity:.75;white-space:nowrap">说话人</span>
          <select class="vid-speaker" style="flex:1;font-size:11px">${speakerOpts(s.speaker || 'narrator', s.characters)}</select>
          <input class="vid-emotion" value="${esc(s.emotion || '')}" placeholder="情绪（冷峻/轻声/怒吼）" style="width:118px;font-size:11px" title="表演情绪（透传给云端 CV 与本机 IndexTTS2）" />
          <button type="button" class="btn tiny vid-preview-shot-tts" title="试听本镜台词配音">▶</button>
        </div>
        <textarea class="vid-narr" rows="2" placeholder="角色台词（无对白纯画面镜留空，靠环境音推进）" style="width:100%;font-size:12px">${esc(s.narration || '')}</textarea>
        <textarea class="vid-prompt" rows="2" placeholder="English video prompt" style="width:100%;font-size:11px;opacity:.9">${esc(s.prompt || '')}</textarea>
        <input class="vid-ambience" value="${esc(s.ambience || '')}" placeholder="English ambient sound / SFX（可选）" style="width:100%;font-size:11px;opacity:.85" />
        ${s.render?.fileRel ? `<div style="display:flex;flex-direction:column;gap:6px">
          <div style="font-size:11px;opacity:.75;display:flex;justify-content:space-between">
            <span>模式：${s.render.mode === 'ref2va' ? '🎭 Ref2V 锁脸' : '🖼 I2V 图生视频'} · ${(s.render.duration || s.seconds || 5).toFixed(1)}s</span>
            ${s.render.renderSec ? `<span>耗时 ${s.render.renderSec}s</span>` : ''}
          </div>
          <video src="${vidFileUrl(s.render.fileRel)}" controls style="width:100%;max-height:190px;border-radius:6px;background:#000"></video>
          ${qaRels.length ? `<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:4px">
            ${qaRels.map((rel, qi) => `<a href="${vidFileUrl(rel)}" target="_blank" title="${['首帧', '中帧', '尾帧'][qi] || 'QA帧'}" style="display:block;position:relative">
              <img src="${vidFileUrl(rel)}" style="width:100%;height:68px;object-fit:cover;border-radius:4px;background:#111" />
              <span style="position:absolute;left:4px;bottom:3px;font-size:10px;background:rgba(0,0,0,.65);color:#fff;padding:0 4px;border-radius:3px">${['首', '中', '尾'][qi] || qi + 1}</span>
            </a>`).join('')}
          </div>` : ''}
        </div>` : ''}
      </div>`;
    }).join('') : '<div class="modal-hint">点击「生成分镜」为此集生成镜头表，或点「➕ 新增镜头」手动添加。</div>'}
    </div>
  `;

  $('#vidBoardEpSel')?.addEventListener('change', (ev) => { vidCurEp = Number(ev.target.value); renderVideoModal(); });
  $('#vidGenSbBtn')?.addEventListener('click', () => startVidJob('/api/book/video/storyboard', {
    book: CUR.slug, episodeIndex: ep.index, aspect: $('#vidAspect').value,
    dialogueMode: $('#vidDialogueMode')?.value || 'drama',
  }));
  $('#vidAddShotBtn')?.addEventListener('click', async () => {
    try {
      await api('/api/book/video/shot/add', 'POST', { book: CUR.slug, episodeIndex: ep.index });
      toast('已新增镜头');
      await refreshVideoPlan();
    } catch (e) { $('#vidErr').textContent = e.message; }
  });
  $('#vidUploadKfTrigger')?.addEventListener('click', () => $('#vidUploadKf')?.click());
  $('#vidGenAllKfBtn')?.addEventListener('click', () => startVidJob('/api/book/video/shot/gen-keyframe', {
    book: CUR.slug, episodeIndex: ep.index, aspect: $('#vidAspect').value, onlyMissing: true,
  }));
  $('#vidQaAllBtn')?.addEventListener('click', () => startVidJob('/api/book/video/shot/qa', {
    book: CUR.slug, episodeIndex: ep.index,
  }));
  $('#vidRenderAllBtn')?.addEventListener('click', () => startVidJob('/api/book/video/shot/render', {
    book: CUR.slug, episodeIndex: ep.index, defaultKeyframeRef: vidKeyframes[0]?.ref || 'cover_bg',
    quality: $('#vidRenderQuality')?.value || ep.quality || 'hd',
    voiceMode: $('#vidVoiceMode')?.value || ep.voiceMode || 'tts',
  }));
  $('#vidToExportBtn')?.addEventListener('click', () => setVidStep('export'));

  shotBox.querySelectorAll('.vid-shot').forEach((card) => {
    const idx = Number(card.dataset.shot);
    const saveShot = (seedOverride) => api('/api/book/video/shot/update', 'POST', {
      book: CUR.slug, episodeIndex: ep.index, shotIndex: idx,
      keyframeRef: card.querySelector('.vid-kf')?.value || '',
      seconds: Number(card.querySelector('.vid-sec')?.value) || 5,
      seed: seedOverride !== undefined ? seedOverride : (Number(card.querySelector('.vid-seed')?.value) || undefined),
      speaker: card.querySelector('.vid-speaker')?.value || 'narrator',
      emotion: card.querySelector('.vid-emotion')?.value.trim() || '',
      narration: card.querySelector('.vid-narr')?.value || '',
      prompt: card.querySelector('.vid-prompt')?.value || '',
      ambience: card.querySelector('.vid-ambience')?.value || '',
    });
    card.querySelector('.vid-save')?.addEventListener('click', async () => {
      try { await saveShot(); toast(`第 ${idx} 镜已保存`); await refreshVideoPlan(); } catch (e) { $('#vidErr').textContent = e.message; }
    });
    card.querySelector('.vid-preview-shot-tts')?.addEventListener('click', async () => {
      const text = card.querySelector('.vid-narr')?.value.trim() || '';
      if (!text) { toast('本镜没有台词（纯画面镜）'); return; }
      const speaker = card.querySelector('.vid-speaker')?.value || 'narrator';
      const emotion = card.querySelector('.vid-emotion')?.value.trim() || '';
      $('#vidErr').textContent = '';
      $('#vidStatus').textContent = `⏳ 正在试听第 ${idx} 镜（${speaker === 'narrator' ? '旁白' : speaker}）…`;
      try {
        const r = await api('/api/book/video/voice/preview', 'POST', { book: CUR.slug, speaker, emotion, text });
        const aud = new Audio(`${API}${r.url}&t=${Date.now()}`);
        aud.play().catch(() => {});
        $('#vidStatus').textContent = `✅ 第 ${idx} 镜试听（${r.provider}${r.voice ? ' / ' + r.voice : ''} · ${(r.duration || 0).toFixed(1)}s）`;
      } catch (e) { $('#vidErr').textContent = e.message; $('#vidStatus').textContent = ''; }
    });
    card.querySelector('.vid-del-shot')?.addEventListener('click', async () => {
      try {
        await api('/api/book/video/shot/delete', 'POST', { book: CUR.slug, episodeIndex: ep.index, shotIndex: idx });
        toast(`已删除第 ${idx} 镜`);
        await refreshVideoPlan();
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
    card.querySelector('.vid-gen-kf')?.addEventListener('click', async () => {
      try {
        await saveShot();
        await startVidJob('/api/book/video/shot/gen-keyframe', {
          book: CUR.slug, episodeIndex: ep.index, shotIndex: idx, aspect: $('#vidAspect').value,
        });
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
    card.querySelector('.vid-qa-shot')?.addEventListener('click', async () => {
      try {
        await saveShot();
        await startVidJob('/api/book/video/shot/qa', {
          book: CUR.slug, episodeIndex: ep.index, shotIndex: idx,
        });
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
    card.querySelector('.vid-render')?.addEventListener('click', async () => {
      try {
        await saveShot();
        await startVidJob('/api/book/video/shot/render', {
          book: CUR.slug, episodeIndex: ep.index, shotIndex: idx, force: true,
          defaultKeyframeRef: vidKeyframes[0]?.ref || 'cover_bg',
          quality: $('#vidRenderQuality')?.value || ep.quality || 'hd',
          voiceMode: $('#vidVoiceMode')?.value || ep.voiceMode || 'tts',
        });
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
    card.querySelector('.vid-reroll')?.addEventListener('click', async () => {
      try {
        const nextSeed = Math.floor(100000 + Math.random() * 899999);
        const inp = card.querySelector('.vid-seed');
        if (inp) inp.value = String(nextSeed);
        await saveShot(nextSeed);
        await startVidJob('/api/book/video/shot/render', {
          book: CUR.slug, episodeIndex: ep.index, shotIndex: idx, force: true,
          defaultKeyframeRef: vidKeyframes[0]?.ref || 'cover_bg',
          quality: $('#vidRenderQuality')?.value || ep.quality || 'hd',
          voiceMode: $('#vidVoiceMode')?.value || ep.voiceMode || 'tts',
        });
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
  });

  if (expBox) {
    const allRendered = shots.length > 0 && shots.every((s) => s.render?.fileRel);
    const pc = ep.publishCopy || null;
    expBox.innerHTML = `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px">
        <div><b>④ 合成与交付 · 第 ${ep.index} 集《${esc(ep.title)}》</b> (${shots.filter((s) => s.render?.fileRel).length}/${shots.length} 镜已渲染)</div>
        <div class="btn-row" style="gap:8px;flex-wrap:wrap">
          <button class="btn primary" id="vidComposeBtn" ${allRendered ? '' : 'disabled'}>🎞️ 合成成片 (MP4)</button>
          <button class="btn" id="vidExportJianyingBtn" ${allRendered ? '' : 'disabled'}>📦 导出剪映草稿</button>
          <button class="btn" id="vidGenPublishCopyBtn">📝 生成发布文案</button>
          <button class="btn ghost" id="vidOpenEpDirBtn">📂 打开本集目录</button>
        </div>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:10px;margin-bottom:12px">
        <label class="field" style="margin:0"><span style="font-size:12px">配音引擎选择（云端爆款 CV / 本机免费）</span>
          <select id="vidComposeTtsProvider">
            ${(vidTtsProviders.length ? vidTtsProviders : [
              { id: 'auto', label: '✨ 自动择优（优先已配云端 CV，无 Key 兜底本机）' },
              { id: 'minimax', label: '🎭 MiniMax 海螺语音（演技最强 · ¥2-3.5/万字）' },
              { id: 'dashscope', label: '💰 阿里云百炼 Qwen-TTS（最便宜 · ¥0.8/万字）' },
              { id: 'doubao', label: '🔥 火山豆包语音（抖音网感 · ¥5.0/万字）' },
              { id: 'local', label: '🖥️ 本机 IndexTTS2（免费离线）' },
            ]).map((tp) => {
              const badge = tp.cloud ? (vidTtsStatus[tp.id] ? ' ✅' : ' (未配Key)') : '';
              return `<option value="${esc(tp.id)}" ${(ep.ttsProvider || vidTtsStatus.preferred || 'auto') === tp.id ? 'selected' : ''}>${esc(tp.label + badge)}</option>`;
            }).join('')}
          </select>
        </label>
        <label class="field" style="margin:0"><span style="font-size:12px">人声合成方案</span>
          <select id="vidComposeVoiceMode">
            <option value="tts" ${(ep.voiceMode || 'tts') === 'tts' ? 'selected' : ''}>🎤 影院级多角色配音（按上方引擎 + 侧链闪避，推荐）</option>
            <option value="native" ${ep.voiceMode === 'native' ? 'selected' : ''}>👄 保留 H3 原生对口型人声（自动响度增强）</option>
          </select>
        </label>
        <label class="field" style="margin:0"><span style="font-size:12px">网络声音流派预设（语速 / 空间混响 / 节奏）</span>
          <select id="vidAudioStyle">
            ${(vidAudioPresets.length ? vidAudioPresets : [
              { id: 'donghua_noir', label: '🎬 国漫暗黑悬疑电影派（推荐 · B站/精品番剧）' },
              { id: 'douyin_fast', label: '🔥 抖音/红果强情绪快节奏派（高完播/强卡点）' },
              { id: 'storyteller', label: '📖 网文说书/爽文解说漫剧派（强钩子旁白）' },
            ]).map((ap) => `<option value="${esc(ap.id)}" ${(ep.audioStyle || 'donghua_noir') === ap.id ? 'selected' : ''}>${esc(ap.label)}</option>`).join('')}
          </select>
        </label>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px;margin:0">
          <input type="checkbox" id="vidAutoScore" /> <span>🎵 自动生成悬疑氛围垫乐（无真人器乐 BGM 时可选）</span>
        </label>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px;margin:0">
          <input type="checkbox" id="vidUpscaleAnime" ${vidAnimeUpscaler ? 'checked' : ''} ${vidAnimeUpscaler ? '' : 'disabled'} /> <span>✨ RealESRGAN 2D 动画 AI 超分至 1080×1920${vidAnimeUpscaler ? '（已就绪）' : '（未装模型）'}</span>
        </label>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px;margin:0">
          <input type="checkbox" id="vidBurnSub" checked /> <span>自动烧录短剧字幕 (ASS，自动分片防劈词)</span>
        </label>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px;margin:0">
          <input type="checkbox" id="vidUseTts" checked /> <span>启用多角色 / 旁白配音（native 模式仅配残余旁白）</span>
        </label>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px;margin:0">
          <input type="checkbox" id="vidTrimTts" checked /> <span>✂ 按配音自动收紧镜头节奏（去拖尾）</span>
        </label>
        <label class="field" style="margin:0"><span style="font-size:12px">可选 BGM 音频（支持自动闪避）</span>
          <div style="display:flex;gap:6px;align-items:center">
            <input id="vidBgmPath" placeholder="留空则不叠加，或点右侧上传" style="flex:1" />
            <label class="btn tiny" style="cursor:pointer;margin:0">📤 上传<input id="vidUploadBgm" type="file" accept="audio/*" hidden /></label>
          </div>
        </label>
        <label class="field" style="margin:0"><span style="font-size:12px">BGM 音量 (0.05 – 0.5)</span>
          <input id="vidBgmVol" type="number" step="0.02" min="0.02" max="0.8" value="0.16" />
        </label>
      </div>
      ${ep.outputRel ? `<div style="padding:12px;background:rgba(31,209,178,.08);border:1px solid rgba(31,209,178,.3);border-radius:8px;margin-bottom:12px">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap">
          <div style="font-size:13px">✅ 成片已导出（${(ep.outputDuration || 0).toFixed(1)}s）</div>
          <div style="display:flex;gap:6px">
            <a class="btn tiny" href="${vidFileUrl(ep.outputRel)}" download="episode-${ep.index}.mp4">⬇ 下载 MP4</a>
            <button class="btn tiny" id="vidOpenJianyingDirBtn">📂 打开剪映草稿目录</button>
          </div>
        </div>
        <video src="${vidFileUrl(ep.outputRel)}" controls style="max-height:360px;border-radius:6px;background:#000"></video>
      </div>` : '<div class="modal-hint" style="margin-bottom:12px">所有镜头渲染完成后，点击「🎞️ 合成成片 (MP4)」或「📦 导出剪映草稿」。</div>'}
      ${pc ? `<div style="padding:12px;border:1px solid var(--border,#2c2a3a);border-radius:8px;display:flex;flex-direction:column;gap:8px">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <b style="font-size:13px">📣 短剧发布文案（抖音 / 快手 / 小红书）</b>
          <button class="btn tiny" id="vidCopyPublishBtn">📋 一键复制全部</button>
        </div>
        ${pc.coverText?.length ? `<div style="font-size:12px"><b>封面花字：</b>${esc(pc.coverText.join(' / '))}</div>` : ''}
        ${pc.titles?.length ? `<div style="font-size:12px"><b>候选标题：</b><ol style="margin:4px 0 0 18px;padding:0">${pc.titles.map((t) => `<li>${esc(t)}</li>`).join('')}</ol></div>` : ''}
        ${pc.caption ? `<div style="font-size:12px;line-height:1.5"><b>平台简介：</b>${esc(pc.caption)}</div>` : ''}
        ${pc.hashtags?.length ? `<div style="font-size:12px;color:#7D8BFF">${pc.hashtags.map((h) => '#' + esc(h)).join(' ')}</div>` : ''}
      </div>` : ''}
    `;
    $('#vidComposeBtn')?.addEventListener('click', () => startVidJob('/api/book/video/episode/compose', {
      book: CUR.slug,
      episodeIndex: ep.index,
      ttsProvider: $('#vidComposeTtsProvider')?.value || '',
      voiceMode: $('#vidComposeVoiceMode')?.value || ep.voiceMode || 'tts',
      audioStyle: $('#vidAudioStyle')?.value || ep.audioStyle || 'donghua_noir',
      autoScore: !!$('#vidAutoScore')?.checked,
      upscaleAnime: !!$('#vidUpscaleAnime')?.checked,
      useTts: !!$('#vidUseTts')?.checked,
      burnSubtitles: !!$('#vidBurnSub')?.checked,
      trimToTts: !!$('#vidTrimTts')?.checked,
      bgmPath: $('#vidBgmPath')?.value.trim() || '',
      bgmVolume: Number($('#vidBgmVol')?.value) || 0.24,
    }));
    $('#vidGenPublishCopyBtn')?.addEventListener('click', () => startVidJob('/api/book/video/episode/publish-copy', {
      book: CUR.slug, episodeIndex: ep.index,
    }));
    $('#vidOpenEpDirBtn')?.addEventListener('click', async () => {
      try { await api('/api/book/video/open-dir', 'POST', { book: CUR.slug, episodeIndex: ep.index }); }
      catch (e) { $('#vidErr').textContent = e.message; }
    });
    $('#vidOpenJianyingDirBtn')?.addEventListener('click', async () => {
      try { await api('/api/book/video/open-dir', 'POST', { book: CUR.slug, episodeIndex: ep.index, sub: 'jianying' }); }
      catch (e) { $('#vidErr').textContent = e.message; }
    });
    $('#vidCopyPublishBtn')?.addEventListener('click', async () => {
      if (!pc) return;
      const txt = [
        pc.titles?.[0] || '',
        pc.caption || '',
        (pc.hashtags || []).map((h) => '#' + h).join(' '),
      ].filter(Boolean).join('\n\n');
      try { await navigator.clipboard.writeText(txt); toast('发布文案已复制'); }
      catch { toast('复制失败，请手动选中复制'); }
    });
    $('#vidUploadBgm')?.addEventListener('change', (ev) => {
      const f = ev.target.files?.[0];
      if (!f || !CUR) return;
      const rd = new FileReader();
      rd.onload = async () => {
        try {
          const r = await api('/api/book/video/upload-bgm', 'POST', { book: CUR.slug, filename: f.name, dataUrl: rd.result });
          if ($('#vidBgmPath')) $('#vidBgmPath').value = r.path || '';
          toast('BGM 已上传');
        } catch (e) { $('#vidErr').textContent = e.message; }
      };
      rd.readAsDataURL(f);
    });
    $('#vidExportJianyingBtn')?.addEventListener('click', async () => {
      try {
        const r = await api('/api/book/video/episode/export-jianying', 'POST', { book: CUR.slug, episodeIndex: ep.index });
        toast('已导出剪映草稿：' + r.outDir);
        $('#vidStatus').textContent = '✅ 剪映草稿已导出到：' + r.outDir;
      } catch (e) { $('#vidErr').textContent = e.message; }
    });
  }
}

async function refreshVideoPlan() {
  if (!CUR) return;
  const r = await api('/api/book/video/plan', 'POST', { book: CUR.slug });
  vidPlan = r.plan || { episodes: [] };
  vidBible = r.bible || { visualStyle: '', narratorVoice: '', narratorEdgeVoice: '', characters: [] };
  vidRef2V = !!r.ref2vaReady;
  vidAnimeUpscaler = !!r.animeUpscalerReady;
  vidKeyframes = r.keyframes || [];
  vidEdgeVoices = r.edgeVoices || [];
  vidVoicePresets = r.voicePresets || [];
  vidStylePresets = r.visualStylePresets || [];
  vidAudioPresets = r.audioStylePresets || [];
  vidTtsProviders = r.ttsProviders || [];
  vidProviderVoices = r.providerVoices || {};
  vidTtsStatus = r.ttsStatus || { preferred: 'auto', active: 'local' };
  vidVoiceSamples = r.voiceSamples || [];
  renderVideoBible();
  renderVideoModal();
}
function stopVidPoll() { if (vidPoll) { clearInterval(vidPoll); vidPoll = null; } }
async function startVidJob(endpoint, payload) {
  if (!CUR) return;
  $('#vidErr').textContent = '';
  $('#vidStatus').textContent = '⏳ 正在执行…';
  try {
    await api(endpoint, 'POST', payload);
    stopVidPoll();
    vidPoll = setInterval(async () => {
      try {
        const s = await api('/api/book/video/job-status', 'POST', { book: CUR.slug });
        if (s.msg) $('#vidStatus').textContent = (s.status === 'running' ? '⏳ ' : s.status === 'error' ? '❌ ' : '✅ ') + s.msg;
        if (s.status === 'done') {
          stopVidPoll();
          await refreshVideoPlan();
          toast('完成');
        } else if (s.status === 'error') {
          stopVidPoll();
          $('#vidErr').textContent = s.error || '执行失败';
        }
      } catch {}
    }, 2000);
  } catch (e) { $('#vidErr').textContent = e.message; $('#vidStatus').textContent = ''; }
}
async function refreshVideoPreflight() {
  const box = $('#vidPreflight');
  if (!box) return;
  try {
    const r = await api('/api/local/probe-video', 'POST', {});
    const lines = [];
    for (const b of (r.blockers || [])) lines.push(`❌ ${esc(b)}`);
    for (const w of (r.warnings || [])) lines.push(`⚠️ ${esc(w)}`);
    if (!lines.length) { box.classList.add('hidden'); box.innerHTML = ''; return; }
    const hasErr = (r.blockers || []).length > 0;
    const comfyDown = r.checks?.comfy && !r.checks.comfy.ok;
    box.style.background = hasErr ? 'rgba(255,90,90,.12)' : 'rgba(255,159,67,.12)';
    box.style.border = `1px solid ${hasErr ? 'rgba(255,90,90,.45)' : 'rgba(255,159,67,.45)'}`;
    box.innerHTML = `<div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
      <div>${lines.join('<br>')}</div>
      <div class="btn-row" style="gap:6px">
        ${comfyDown ? '<button class="btn tiny primary" id="vidStartComfyBtn">▶ 一键启动 ComfyUI</button>' : ''}
        <button class="btn tiny" id="vidRecheckEngineBtn">🔄 重新检测</button>
      </div>
    </div>`;
    box.classList.remove('hidden');
    $('#vidRecheckEngineBtn')?.addEventListener('click', () => refreshVideoPreflight());
    $('#vidStartComfyBtn')?.addEventListener('click', async () => {
      const btn = $('#vidStartComfyBtn');
      if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在启动 ComfyUI…'; }
      $('#vidErr').textContent = '';
      try {
        const res = await api('/api/local/start-comfyui', 'POST', {});
        toast(res.alreadyRunning ? 'ComfyUI 已在运行' : (res.started ? 'ComfyUI 已就绪' : (res.note || '正在启动 ComfyUI')));
        await refreshVideoPreflight();
      } catch (e) {
        $('#vidErr').textContent = e.message;
        if (btn) { btn.disabled = false; btn.textContent = '▶ 一键启动 ComfyUI'; }
      }
    });
  } catch {}
}
const openVideoModal = async () => {
  if (!CUR) return;
  vidPlan = { episodes: [] };
  vidBible = { visualStyle: '', narratorVoice: '', narratorEdgeVoice: '', characters: [] };
  vidKeyframes = [];
  vidCurEp = 1;
  $('#vidBookTitle').textContent = '🎬 AI 导演工作台 · ' + CUR.title;
  $('#vidErr').textContent = '';
  $('#vidStatus').textContent = '';
  $('#vidPreflight')?.classList.add('hidden');
  showView('video');
  try {
    await Promise.all([refreshVideoPlan(), refreshVideoPreflight()]);
    setVidStep(vidPlan?.episodes?.length ? 'board' : 'assets');
  } catch (e) { $('#vidErr').textContent = e.message; }
};
$('#btnVideo')?.addEventListener('click', openVideoModal);
$('#btnVideoTop')?.addEventListener('click', openVideoModal);
$('#vidClose')?.addEventListener('click', () => { stopVidPoll(); showView('shelf'); });
$('#vidKind')?.addEventListener('change', () => {
  $('#vidSec').value = $('#vidKind').value === 'trailer' ? 45 : 90;
});
$('#vidPlanBtn')?.addEventListener('click', () => startVidJob('/api/book/video/episodes/plan', {
  book: CUR.slug,
  kind: $('#vidKind').value,
  fromChapter: Number($('#vidFrom').value) || undefined,
  toChapter: Number($('#vidTo').value) || undefined,
  targetSeconds: Number($('#vidSec').value) || 90,
}));
$('#vidUploadKf')?.addEventListener('change', (ev) => {
  const f = ev.target.files?.[0];
  if (!f || !CUR) return;
  const rd = new FileReader();
  rd.onload = async () => {
    try {
      await api('/api/book/video/upload-keyframe', 'POST', { book: CUR.slug, filename: f.name, dataUrl: rd.result });
      toast('关键帧已上传');
      await refreshVideoPlan();
    } catch (e) { $('#vidErr').textContent = e.message; }
  };
  rd.readAsDataURL(f);
  ev.target.value = '';
});
// ===== 书名实验工作台 & 全账号多书名实验中心 =====
let neCurBook = null, nePoll = null, neManifest = null, neCurFqData = null;
const NE_PALETTES = [
  ['#FFF2CC', '#F2C14E'],
  ['#FFFFFF', '#7FD8FF'],
  ['#FFE8D6', '#FF6B4A'],
  ['#E8FFF5', '#52E5A8'],
  ['#F8E8FF', '#D4A373'],
];
function neSplitTitleCN(title) {
  const s = String(title || '').trim();
  const m = s.match(/^(.{3,9}?)[，：！？](.+)$/);
  if (m && m[1].length <= 9 && m[2].length <= 9) return [m[1], m[2]];
  if (s.length <= 7) return [s];
  const mid = Math.ceil(s.length / 2);
  return [s.slice(0, mid), s.slice(mid)];
}
function openNameExp(book) {
  if (!book) return;
  neCurBook = book;
  neCurFqData = null;
  const fqBookId = (book.publish && book.publish.bookId) || (book.fanqie && book.fanqie.bookId) || '';
  $('#neBookTitle').textContent = book.title + (fqBookId ? ` (#${fqBookId})` : '');
  $('#neErr').textContent = ''; $('#neHint').textContent = ''; $('#neGrid').innerHTML = ''; $('#neGen').disabled = false;
  if ($('#neFanqieBanner')) { $('#neFanqieBanner').classList.add('hidden'); $('#neFanqieBanner').innerHTML = ''; }
  $('#nameExpModal').classList.remove('hidden');
  api('/api/book/name-experiment-status', 'POST', { book: book.slug }).then(s => {
    if (s.manifest && s.manifest.author && $('#neAuthor')) $('#neAuthor').value = s.manifest.author;
    if (s.manifest && s.manifest.items) neRender(s.manifest);
    if (s.status === 'running') { $('#neHint').textContent = '⏳ 生成中…'; $('#neGen').disabled = true; neStartPoll(); }
  }).catch(() => {});
  if (fqBookId) neRefreshBookFanqieStatus(false);
}
$('#btnNameExpFromWrite')?.addEventListener('click', () => { if (CUR) openNameExp(CUR); else toast('请先选择一本书'); });

async function neRefreshBookFanqieStatus(showToast = true) {
  if (!neCurBook) return;
  const banner = $('#neFanqieBanner');
  if (!banner) return;
  banner.classList.remove('hidden');
  banner.innerHTML = `<span class="ne-fq-tag">📡 正在向番茄查询《${esc(neCurBook.title)}》的多书名实验状态与资格…</span>`;
  try {
    const r = await api('/api/fanqie/name-experiments-scan', 'POST', { book: neCurBook.slug });
    const b = (r.books || [])[0];
    if (!b) {
      banner.innerHTML = `<span class="ne-fq-tag warn">⚠️ 未在当前番茄账号中找到该书（请确认书籍已绑定番茄 BookID）</span>`;
      return;
    }
    neCurFqData = b;
    const renderExpBadge = (label, exp) => {
      if (!exp) return `<span class="ne-fq-tag">${esc(label)}：无数据</span>`;
      const cls = exp.eligible ? 'eligible' : ((exp.isRunning || [3, 5, 6].includes(exp.status)) ? 'active' : ((exp.isDone || [7, 8].includes(exp.status)) ? 'done' : 'warn'));
      const condHtml = (exp.conditions || []).map(c => `<span class="nec-cond ${c.ok ? 'ok' : 'fail'}">${c.ok ? '✓' : '✗'}${esc(c.desc)}</span>`).join(' ');
      const names = (exp.detailList || []).map(d => `《${esc(d.book_name)}》`).join('、');
      return `<div style="display:flex;flex-wrap:wrap;gap:6px;align-items:center;width:100%;">
        <span class="ne-fq-tag ${cls}">${esc(label)}：${esc(exp.statusText)}</span>
        ${condHtml}
        ${names ? `<span style="font-size:11px;color:#b8c0e0;">已提方案：${names}</span>` : ''}
      </div>`;
    };
    banner.innerHTML = renderExpBadge('20-50万字实验', b.exp1) + renderExpBadge('100万字实验', b.exp2);
    if (showToast) toast('已更新番茄多书名实验资格与状态');
  } catch (e) {
    banner.innerHTML = `<span class="ne-fq-tag warn">⚠️ 查询失败：${esc(e.message)}</span>`;
  }
}
$('#neRefreshFq')?.addEventListener('click', () => neRefreshBookFanqieStatus(true));

function neRender(manifest) {
  neManifest = manifest;
  const items = (manifest && manifest.items) || [];
  if (!items.length) { $('#neGrid').innerHTML = ''; return; }
  const author = ($('#neAuthor')?.value || manifest.author || '光头通').trim();
  $('#neGrid').innerHTML = items.map((it, i) => `
    <div class="ne-card" data-card-i="${i}">
      <div class="ne-card-cover-wrap">
        ${it.bg ? `<canvas class="ne-cover" width="600" height="800" data-i="${i}"></canvas>` : '<div class="ne-noimg">封面失败</div>'}
        <button class="ne-regen-btn" data-regen="${it.i || (i + 1)}" title="重新生成这张封面底图">🔄 换底图</button>
      </div>
      <input class="ne-title-input" maxlength="15" data-i="${i}" value="${esc(it.title || '')}" placeholder="输入候选书名（≤15字）" title="直接修改书名，封面实时重绘"/>
      <div class="ne-meta-row">
        <span class="ne-hook" title="${esc(it.hook || '')}">${esc(it.hook || `方案 #${i + 1}`)} · <span class="ne-char-cnt" data-cnt-i="${i}">${(it.title || '').length}/15字</span></span>
        <span class="ne-dup-tag" id="neDupTag_${i}">未查重</span>
      </div>
    </div>`).join('');
  $('#neGrid').querySelectorAll('canvas.ne-cover').forEach(cv => {
    const idx = +cv.getAttribute('data-i');
    const it = items[idx];
    const url = `${API}/api/book/exp-image?book=${encodeURIComponent(neCurBook.slug)}&file=${encodeURIComponent(it.bg)}&t=${manifest.updatedAt || manifest.generatedAt || Date.now()}`;
    neDrawCover(cv, url, it.title, idx, author).catch(() => {});
  });
  $('#neGrid').querySelectorAll('input.ne-title-input').forEach(inp => {
    inp.addEventListener('input', () => {
      const idx = +inp.getAttribute('data-i');
      const val = inp.value.trim();
      if (neManifest && neManifest.items && neManifest.items[idx]) neManifest.items[idx].title = val;
      const cntEl = $('#neGrid').querySelector(`[data-cnt-i="${idx}"]`);
      if (cntEl) cntEl.textContent = `${val.length}/15字`;
      const dupEl = $(`#neDupTag_${idx}`);
      if (dupEl) { dupEl.className = 'ne-dup-tag'; dupEl.textContent = '已改·待查重'; }
      const cv = $('#neGrid').querySelector(`canvas.ne-cover[data-i="${idx}"]`);
      const it = items[idx];
      if (cv && it && it.bg) {
        const url = `${API}/api/book/exp-image?book=${encodeURIComponent(neCurBook.slug)}&file=${encodeURIComponent(it.bg)}&t=${manifest.updatedAt || manifest.generatedAt || ''}`;
        neDrawCover(cv, url, val, idx, ($('#neAuthor')?.value || '光头通').trim()).catch(() => {});
      }
    });
  });
  $('#neGrid').querySelectorAll('button.ne-regen-btn').forEach(btn => {
    btn.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      if (!neCurBook) return;
      const itemIdx = +btn.getAttribute('data-regen');
      const oldTxt = btn.textContent;
      btn.disabled = true; btn.textContent = '⏳ 生成中…';
      try {
        const r = await api('/api/book/name-experiment-regen-one', 'POST', { book: neCurBook.slug, index: itemIdx });
        if (r.manifest) neRender(r.manifest);
        toast(`第 ${itemIdx} 张封面底图已更新`);
      } catch (e) {
        toast('重绘底图失败：' + e.message);
        btn.disabled = false; btn.textContent = oldTxt;
      }
    });
  });
}
$('#neAuthor')?.addEventListener('input', () => {
  if (!neManifest || !neManifest.items || !neCurBook) return;
  const author = ($('#neAuthor').value || '光头通').trim();
  $('#neGrid').querySelectorAll('canvas.ne-cover').forEach(cv => {
    const idx = +cv.getAttribute('data-i');
    const it = neManifest.items[idx];
    if (it && it.bg) {
      const url = `${API}/api/book/exp-image?book=${encodeURIComponent(neCurBook.slug)}&file=${encodeURIComponent(it.bg)}&t=${neManifest.updatedAt || neManifest.generatedAt || ''}`;
      neDrawCover(cv, url, it.title, idx, author).catch(() => {});
    }
  });
});

// 无字底图 + 书名 → 画布（600×800 黄金下三分之一双层金框 + 菱形分割线 + 双行均衡大字 + 作者署名，自动裁除底部水印）
function neDrawCover(canvas, bgUrl, title, idx = 0, author = '光头通') {
  return new Promise((resolve, reject) => {
    const img = new Image(); img.crossOrigin = 'anonymous';
    img.onload = () => {
      const W = 600, H = 800, c = canvas.getContext('2d');
      const iw = img.naturalWidth, ih = img.naturalHeight;
      // 优先取顶部 3:4 区域（规避 768x1344 底图右下角 AI 水印）
      const targetH = Math.round(iw * 4 / 3);
      if (ih >= targetH) {
        c.drawImage(img, 0, 0, iw, targetH, 0, 0, W, H);
      } else {
        const s = Math.max(W / iw, H / ih), dw = iw * s, dh = ih * s;
        c.drawImage(img, (W - dw) / 2, (H - dh) / 2, dw, dh);
      }
      // 顶部微暗 + 下三分之一重暗角渐变（y=410..800）
      const gTop = c.createLinearGradient(0, 0, 0, 120);
      gTop.addColorStop(0, 'rgba(6,8,14,0.45)'); gTop.addColorStop(1, 'rgba(6,8,14,0)');
      c.fillStyle = gTop; c.fillRect(0, 0, W, 120);
      const gBot = c.createLinearGradient(0, 410, 0, H);
      gBot.addColorStop(0, 'rgba(8,10,16,0)');
      gBot.addColorStop(0.35, 'rgba(8,10,16,0.68)');
      gBot.addColorStop(1, 'rgba(8,10,16,0.95)');
      c.fillStyle = gBot; c.fillRect(0, 410, W, H - 410);

      const [mainColor, accentColor] = NE_PALETTES[idx % NE_PALETTES.length];
      // 双层国风边框
      c.strokeStyle = accentColor; c.globalAlpha = 0.72; c.lineWidth = 2;
      c.strokeRect(18, 18, W - 36, H - 36);
      c.strokeStyle = 'rgba(255,255,255,0.28)'; c.globalAlpha = 1; c.lineWidth = 1;
      c.strokeRect(24, 24, W - 48, H - 48);

      // 装饰分割线 + 中心菱形（y=532）
      const divY = 532;
      c.strokeStyle = accentColor; c.globalAlpha = 0.85; c.lineWidth = 2;
      c.beginPath(); c.moveTo(85, divY); c.lineTo(278, divY); c.moveTo(322, divY); c.lineTo(515, divY); c.stroke();
      c.fillStyle = accentColor;
      c.beginPath(); c.moveTo(300, divY - 7); c.lineTo(309, divY); c.lineTo(300, divY + 7); c.lineTo(291, divY); c.closePath(); c.fill();
      c.globalAlpha = 1;

      // 书名两行均衡排版
      const lines = neSplitTitleCN(title || '未命名');
      const maxLen = Math.max(...lines.map(l => l.length), 1);
      const fsize = lines.length === 1
        ? (maxLen <= 5 ? 68 : maxLen <= 6 ? 60 : 52)
        : (maxLen <= 5 ? 60 : maxLen <= 6 ? 54 : maxLen <= 7 ? 48 : maxLen <= 8 ? 44 : 40);
      c.font = `700 ${fsize}px "STZhongsong","Noto Serif SC","Songti SC","SimSun",serif`;
      c.textAlign = 'center'; c.textBaseline = 'middle';
      let curY = lines.length === 1 ? 625 : 582;
      lines.forEach((ln, li) => {
        const col = (li === 0 || lines.length === 1) ? mainColor : accentColor;
        c.lineJoin = 'round';
        c.shadowColor = 'rgba(0,0,0,0.92)'; c.shadowBlur = 12; c.shadowOffsetY = 4;
        c.strokeStyle = 'rgba(8,8,12,0.96)'; c.lineWidth = 9;
        c.strokeText(ln, W / 2, curY);
        c.fillStyle = col;
        c.fillText(ln, W / 2, curY);
        curY += fsize + 16;
      });
      // 作者署名
      c.shadowBlur = 6; c.shadowOffsetY = 2;
      c.font = `500 22px "Microsoft YaHei","PingFang SC",sans-serif`;
      c.strokeStyle = 'rgba(0,0,0,0.85)'; c.lineWidth = 4;
      const authorText = `${author || '光头通'} · 著`;
      c.strokeText(authorText, W / 2, 742);
      c.fillStyle = 'rgba(235,235,242,0.92)';
      c.fillText(authorText, W / 2, 742);
      c.shadowColor = 'transparent'; c.shadowBlur = 0; c.shadowOffsetY = 0;
      resolve(canvas);
    };
    img.onerror = () => reject(new Error('底图加载失败'));
    img.src = bgUrl;
  });
}

// 🔍 番茄实时书名查重
$('#neCheckDup')?.addEventListener('click', async () => {
  if (!neCurBook || !neManifest || !neManifest.items?.length) { toast('请先生成或填写候选书名'); return; }
  const btn = $('#neCheckDup'); const old = btn.textContent;
  btn.disabled = true; btn.textContent = '⏳ 查重中…';
  $('#neErr').textContent = '';
  try {
    const titles = neManifest.items.map(it => it.title);
    const r = await api('/api/book/name-experiment-check', 'POST', { book: neCurBook.slug, titles });
    const results = r.results || [];
    let passCnt = 0;
    results.forEach((res, i) => {
      const el = $(`#neDupTag_${i}`);
      if (!el) return;
      if (res.ok) { el.className = 'ne-dup-tag ok'; el.textContent = '✓ 可用'; passCnt++; }
      else { el.className = 'ne-dup-tag dup'; el.textContent = '✗ ' + (res.msg || '重复/不合规'); }
    });
    $('#neHint').textContent = `🔍 查重完成：${passCnt}/${results.length} 个书名可用`;
    toast(`番茄书名查重完成：${passCnt}/${results.length} 通过`);
  } catch (e) {
    $('#neErr').textContent = '查重失败：' + e.message;
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
});

// 💾 保存修改（更新 manifest + 压制服务端/客户端带字封面）
$('#neSaveEdits')?.addEventListener('click', async () => {
  if (!neCurBook || !neManifest || !neManifest.items?.length) return;
  const btn = $('#neSaveEdits'); const old = btn.textContent;
  btn.disabled = true; btn.textContent = '⏳ 保存中…';
  $('#neErr').textContent = '';
  try {
    const author = ($('#neAuthor')?.value || '光头通').trim();
    const r = await api('/api/book/name-experiment-update', 'POST', {
      book: neCurBook.slug,
      items: neManifest.items,
      author,
    });
    if (r.manifest) neManifest = r.manifest;
    await neBakeTitledCovers();
    $('#neHint').textContent = '✅ 已保存书名与全部 600×800 封面（NN.titled.png）';
    toast('已保存书名修改并重新合成封面');
  } catch (e) {
    $('#neErr').textContent = '保存失败：' + e.message;
  } finally {
    btn.disabled = false; btn.textContent = old;
  }
});

function neStartPoll() {
  if (nePoll) clearInterval(nePoll);
  nePoll = setInterval(async () => {
    try {
      const s = await api('/api/book/name-experiment-status', 'POST', { book: neCurBook.slug });
      if (s.msg && s.status === 'running') $('#neHint').textContent = '⏳ ' + s.msg;
      if (s.status === 'done') { clearInterval(nePoll); nePoll = null; $('#neHint').textContent = '✅ 生成完成，可直接改书名、查重或推到番茄'; $('#neGen').disabled = false; if (s.manifest) neRender(s.manifest); }
      else if (s.status === 'error') { clearInterval(nePoll); nePoll = null; $('#neHint').textContent = ''; $('#neErr').textContent = '生成失败：' + (s.error || ''); $('#neGen').disabled = false; }
    } catch {}
  }, 3000);
}
$('#neGen')?.addEventListener('click', async () => {
  if (!neCurBook) return;
  const count = Math.max(2, Math.min(5, Number($('#neCount').value) || 5));
  const author = ($('#neAuthor')?.value || '光头通').trim();
  $('#neErr').textContent = ''; $('#neGen').disabled = true;
  $('#neHint').textContent = `⏳ 生成 ${count} 个书名+封面中（自动适配 Gemini / 智谱 CogView，勿关弹窗）…`;
  try { await api('/api/book/name-experiment', 'POST', { book: neCurBook.slug, count, author }); neStartPoll(); }
  catch (e) { $('#neErr').textContent = e.message; $('#neGen').disabled = false; }
});
$('#neClose')?.addEventListener('click', () => { if (nePoll) { clearInterval(nePoll); nePoll = null; } if (nePushPoll) { clearInterval(nePushPoll); nePushPoll = null; } $('#nameExpModal').classList.add('hidden'); });

// 🚀 推到番茄：把候选书名+封面推到番茄「多书名实验·实验配置」
let nePushPoll = null;
$('#nePush')?.addEventListener('click', async () => {
  if (!neCurBook) return;
  const autoSubmit = !!$('#nePushAuto')?.checked;
  if (autoSubmit && !confirm('开启实验不可逆（会直接向番茄提交 5 组多书名+封面进入审核）。确定自动提交？\n建议核对无误后确认。')) return;
  $('#neErr').textContent = ''; $('#nePush').disabled = true;
  try {
    const author = ($('#neAuthor')?.value || '光头通').trim();
    if (neManifest && neManifest.items) {
      await api('/api/book/name-experiment-update', 'POST', { book: neCurBook.slug, items: neManifest.items, author });
    }
    $('#neHint').textContent = '⏳ 正在合成带书名的 600×800 封面…';
    await neBakeTitledCovers();
    $('#neHint').textContent = '⏳ 正在推到番茄（直传 5 张封面 + 注入 5 组书名）…';
    const r = await api('/api/book/push-name-experiment', 'POST', { book: neCurBook.slug, autoSubmit });
    if (r.already) { $('#neHint').textContent = '⏳ 已在推送中…'; }
    nePushStartPoll();
  } catch (e) { $('#neErr').textContent = e.message; $('#nePush').disabled = false; $('#neHint').textContent = ''; }
});
// 把网格里每张【已叠书名】的画布存回 experiment/NN.titled.png（推番茄时优先用它，封面才带书名）
async function neBakeTitledCovers() {
  const canvases = [...($('#neGrid').querySelectorAll('canvas.ne-cover') || [])];
  const items = (neManifest && neManifest.items) || [];
  for (const cv of canvases) {
    const it = items[+cv.getAttribute('data-i')]; if (!it || !it.bg) continue;
    let dataUrl; try { dataUrl = cv.toDataURL('image/png'); } catch { continue; }
    const file = it.bg.replace(/\.png$/i, '') + '.titled.png';
    try { await api('/api/book/exp-cover-save', 'POST', { book: neCurBook.slug, file, dataUrl }); } catch {}
  }
}
function nePushStartPoll() {
  if (nePushPoll) clearInterval(nePushPoll);
  nePushPoll = setInterval(async () => {
    try {
      const s = await api('/api/book/push-name-experiment-status', 'POST', { book: neCurBook.slug });
      if (s.msg && s.status === 'running') $('#neHint').textContent = '⏳ ' + s.msg;
      if (s.status === 'done') {
        clearInterval(nePushPoll); nePushPoll = null; $('#nePush').disabled = false;
        $('#neHint').textContent = (s.submitted ? '✅ ' : '📝 ') + (s.msg || '完成');
        if (s.msg) toast(s.msg.split('\n')[0]);
        neRefreshBookFanqieStatus(false);
      }
      else if (s.status === 'error') { clearInterval(nePushPoll); nePushPoll = null; $('#nePush').disabled = false; $('#neHint').textContent = ''; $('#neErr').textContent = '推到番茄失败：' + (s.error || ''); }
    } catch {}
  }, 2500);
}

// ===== 全账号多书名实验中心（#nameExpCenterModal）=====
let necBooksData = [], necCurFilter = 'all';
async function openNameExpCenter() {
  $('#nameExpCenterModal').classList.remove('hidden');
  $('#necErr').textContent = '';
  const sel = $('#necProfile');
  if (sel && !sel.options.length) {
    sel.innerHTML = '<option value="">（加载 Unzoo 账号…）</option>';
    try {
      const r = await api('/api/unzoo/profiles', 'POST', {});
      const profiles = r.profiles || [];
      if (!profiles.length) {
        sel.innerHTML = '<option value="">（默认已开番茄窗口）</option>';
      } else {
        const fqFirst = [...profiles].sort((a, b) => ((b.fanqie?.length || 0) - (a.fanqie?.length || 0)));
        sel.innerHTML = fqFirst.map(p => {
          const tag = p.fanqie && p.fanqie.length ? '✓已开番茄' : (p.running ? '○运行中' : '·未启动');
          return `<option value="${esc(p.path)}">${esc(p.name)}（${tag}）</option>`;
        }).join('');
      }
    } catch {
      sel.innerHTML = '<option value="">（默认当前番茄窗口）</option>';
    }
  }
  await necScanAllBooks();
}
async function necScanAllBooks() {
  const btn = $('#necScanBtn'); const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 盘点中…'; }
  $('#necErr').textContent = '';
  $('#necSummary').textContent = '⏳ 正在实时扫描番茄后台全部作品的多书名实验资格与状态…';
  try {
    const profilePath = $('#necProfile')?.value || '';
    const r = await api('/api/fanqie/name-experiments-scan', 'POST', { all: true, profilePath });
    necBooksData = r.books || [];
    necRenderList();
  } catch (e) {
    $('#necErr').textContent = '扫描失败：' + e.message;
    $('#necSummary').textContent = '扫描失败';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '🔄 扫描全账号资格'; }
  }
}
function necRenderList() {
  const listEl = $('#necList'); if (!listEl) return;
  const total = necBooksData.length;
  const eligibleCnt = necBooksData.filter(b => b.canApplyNow).length;
  const activeCnt = necBooksData.filter(b => b.hasRunningOrReview).length;
  const doneCnt = necBooksData.filter(b => b.isDoneAny || [7, 8].includes(b.exp1?.status) || [7, 8].includes(b.exp2?.status)).length;
  $('#necSummary').textContent = `共 ${total} 本作品 · 🟢 可开启 ${eligibleCnt} 本 · 🔵 校验/进行中 ${activeCnt} 本 · ⚪ 已结束 ${doneCnt} 本`;

  const filtered = necBooksData.filter(b => {
    if (necCurFilter === 'eligible') return b.canApplyNow;
    if (necCurFilter === 'active') return b.hasRunningOrReview;
    if (necCurFilter === 'done') return b.isDoneAny || [7, 8].includes(b.exp1?.status) || [7, 8].includes(b.exp2?.status);
    return true;
  });
  if (!filtered.length) {
    listEl.innerHTML = `<div style="padding:28px;text-align:center;color:var(--muted);">当前筛选下暂无书籍</div>`;
    return;
  }
  const renderStage = (label, exp) => {
    if (!exp) return '';
    const cls = exp.eligible ? 'eligible' : ((exp.isRunning || [3, 5, 6].includes(exp.status)) ? 'active' : ((exp.isDone || [7, 8].includes(exp.status)) ? 'done' : 'warn'));
    const conds = (exp.conditions || []).map(c => `<span class="nec-cond ${c.ok ? 'ok' : 'fail'}">${c.ok ? '✓' : '✗'}${esc(c.desc)}</span>`).join('');
    const detailNames = (exp.detailList || []).map(d => `《${esc(d.book_name)}》`).join(' ');
    return `<div class="nec-stage-box">
      <div class="nec-stage-head">
        <span class="nec-stage-name">${esc(label)}</span>
        <span class="ne-fq-tag ${cls}">${esc(exp.statusText)}</span>
      </div>
      <div class="nec-cond-list">${conds}</div>
      ${detailNames ? `<div class="nec-detail-names">方案：${detailNames}</div>` : ''}
    </div>`;
  };
  listEl.innerHTML = filtered.map(b => {
    const localBook = (STATE.books || []).find(lb => lb.slug === b.localSlug || (lb.publish && String(lb.publish.bookId) === String(b.bookId)) || (lb.fanqie && String(lb.fanqie.bookId) === String(b.bookId)) || lb.title === b.bookName);
    return `<div class="nec-row">
      <div>
        <div class="nec-book-title">《${esc(b.bookName)}》</div>
        <div class="nec-book-id">#${esc(b.bookId)} ${localBook ? `<span style="color:#52e5a8;">· 本地已关联 (${esc(localBook.slug)})</span>` : `<span style="color:#f59e0b;">· 未导入本地</span>`}</div>
      </div>
      <div class="nec-stages">
        ${renderStage('阶段一：20-50万字实验', b.exp1)}
        ${renderStage('阶段二：100万字实验', b.exp2)}
      </div>
      <div class="nec-actions">
        ${localBook
          ? `<button class="primary small" data-open-ne="${esc(localBook.slug)}">🧪 打开实验工作台</button>`
          : `<button class="ghost small" disabled title="请先从番茄导入该书到本地书架">未在本地书架</button>`}
      </div>
    </div>`;
  }).join('');
  listEl.querySelectorAll('[data-open-ne]').forEach(btn => {
    btn.addEventListener('click', () => {
      const slug = btn.getAttribute('data-open-ne');
      const lb = (STATE.books || []).find(x => x.slug === slug);
      if (lb) {
        $('#nameExpCenterModal').classList.add('hidden');
        openNameExp(lb);
      }
    });
  });
}
$('#btnNameExpCenter')?.addEventListener('click', openNameExpCenter);
$('#necScanBtn')?.addEventListener('click', necScanAllBooks);
$('#necClose')?.addEventListener('click', () => $('#nameExpCenterModal').classList.add('hidden'));
$('#necFilter')?.querySelectorAll('.seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $('#necFilter').querySelectorAll('.seg-btn').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    necCurFilter = btn.getAttribute('data-filter') || btn.getAttribute('data-f') || 'all';
    necRenderList();
  });
});

// ===== 番茄全账号流量分析中心（#trafficCenterModal）与单书深度诊断（#trafficDetailModal）=====
let tcData = null, tcCurFilter = 'all';
let tdCurTarget = null; // { bookId, slug, title, profilePath }

async function ensureTrafficProfileSelect(sel) {
  if (!sel || sel.options.length > 1) return;
  try {
    const r = await api('/api/unzoo/profiles', 'POST', {});
    const profiles = r.profiles || [];
    if (profiles.length) {
      const fqFirst = [...profiles].sort((a, b) => ((b.fanqie?.length || 0) - (a.fanqie?.length || 0)));
      sel.innerHTML = '<option value="">自动选择已登录番茄账号</option>' + fqFirst.map(p => {
        const tag = p.fanqie && p.fanqie.length ? '✓已开番茄' : (p.running ? '○运行中' : '·未启动');
        return `<option value="${esc(p.path)}">${esc(p.name)}（${tag}）</option>`;
      }).join('');
    }
  } catch {}
}

async function openTrafficCenter() {
  $('#trafficCenterModal').classList.remove('hidden');
  $('#tcErr').textContent = '';
  await ensureTrafficProfileSelect($('#tcProfile'));
  // 先读本地缓存秒开，再允许用户点刷新（若无缓存则自动采集）
  try {
    const cached = await api('/api/traffic');
    if (cached && cached.cached && Array.isArray(cached.books) && cached.books.length) {
      tcData = cached;
      tcRender();
      $('#tcStatus').textContent = `⚡ 已加载上次采集快照（${(cached.fetchedAt || '').replace('T', ' ').slice(0, 19)}）· 点「🔄 立即刷新全账号流量」可拉取最新实时数据`;
      return;
    }
  } catch {}
  await tcRefresh();
}

async function tcRefresh() {
  const btn = $('#tcRefreshBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在拉取全账号流量…'; }
  $('#tcErr').textContent = '';
  $('#tcStatus').textContent = '⏳ 正在从番茄数据中心与收益页拉取全账号作品数据（约需 8~15 秒）…';
  try {
    const profilePath = $('#tcProfile')?.value || '';
    const includeIncome = $('#tcIncludeIncome')?.checked !== false;
    const r = await api('/api/traffic/overview', 'POST', { profilePath, includeIncome });
    if (!r.ok) throw new Error(r.error || '采集失败');
    tcData = r;
    tcRender();
    $('#tcStatus').textContent = `✅ 实时采集完成（${(r.fetchedAt || '').replace('T', ' ').slice(0, 19)}）`;
  } catch (e) {
    $('#tcErr').textContent = '流量采集失败：' + e.message;
    $('#tcStatus').textContent = '采集失败';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 立即刷新全账号流量'; }
  }
}

function tcRender() {
  const sumEl = $('#tcSummary');
  const listEl = $('#tcList');
  if (!sumEl || !listEl || !tcData) return;
  const s = tcData.summary || {};
  const kpiStyle = 'background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 14px;flex:1;min-width:130px';
  sumEl.innerHTML = `<div style="display:flex;gap:10px;flex-wrap:wrap">
    <div style="${kpiStyle}"><div style="font-size:12px;opacity:.7">📚 账号作品总数</div><div style="font-size:20px;font-weight:700;margin-top:2px">${s.totalBooks || 0} <span style="font-size:12px;font-weight:400;opacity:.75">（连载${s.serializingBooks || 0}/完结${s.finishedBooks || 0}）</span></div></div>
    <div style="${kpiStyle}"><div style="font-size:12px;opacity:.7">🔥 昨日总阅读 UV</div><div style="font-size:20px;font-weight:700;color:#34D6A6;margin-top:2px">${s.totalDailyReaders || 0}</div></div>
    <div style="${kpiStyle}"><div style="font-size:12px;opacity:.7">👥 14日在读总人数</div><div style="font-size:20px;font-weight:700;color:#60a5fa;margin-top:2px">${s.totalActiveReaders14d || 0}</div></div>
    <div style="${kpiStyle}"><div style="font-size:12px;opacity:.7">⭐ 单日新增书架</div><div style="font-size:20px;font-weight:700;color:#fbbf24;margin-top:2px">+${s.totalShelfDaily || 0}</div></div>
    <div style="${kpiStyle}"><div style="font-size:12px;opacity:.7">💰 昨日番茄收益</div><div style="font-size:20px;font-weight:700;color:#f472b6;margin-top:2px">¥${Number(s.totalYesterdayIncome || 0).toFixed(2)}</div></div>
    <div style="${kpiStyle}"><div style="font-size:12px;opacity:.7">🏦 活跃书累计稿费</div><div style="font-size:20px;font-weight:700;color:#a78bfa;margin-top:2px">¥${Number(s.totalCumulativeIncome || 0).toFixed(2)}</div></div>
  </div>`;

  const books = (tcData.books || []).filter(b => {
    if (tcCurFilter === 'top') return b.diagnosis?.tierCode === 'top';
    if (tcCurFilter === 'growing') return b.diagnosis?.tierCode === 'growing';
    if (tcCurFilter === 'stalled') return b.diagnosis?.tierCode === 'stalled';
    if (tcCurFilter === 'serial') return b.status === '连载中';
    if (tcCurFilter === 'finished') return b.status === '已完结';
    return true;
  });

  if (!books.length) {
    listEl.innerHTML = `<div style="padding:28px;text-align:center;opacity:.6">当前筛选下暂无作品</div>`;
    return;
  }

  const fmtIncr = (v) => {
    const n = parseFloat(v || '0');
    if (!n) return `<span style="opacity:.5;font-size:11px">--</span>`;
    return n > 0
      ? `<span style="color:#34D6A6;font-size:11px">↑${n}%</span>`
      : `<span style="color:#f87171;font-size:11px">↓${Math.abs(n)}%</span>`;
  };

  listEl.innerHTML = `<table style="width:100%;border-collapse:collapse;font-size:13px">
    <thead>
      <tr style="border-bottom:1px solid rgba(255,255,255,0.12);text-align:left;opacity:.75">
        <th style="padding:8px 6px">#</th>
        <th style="padding:8px 6px">作品名称</th>
        <th style="padding:8px 6px">状态 / 字数</th>
        <th style="padding:8px 6px">昨日阅读UV</th>
        <th style="padding:8px 6px">14日在读</th>
        <th style="padding:8px 6px">昨日加架</th>
        <th style="padding:8px 6px">读完率</th>
        <th style="padding:8px 6px">评分</th>
        <th style="padding:8px 6px">昨日/累计收益</th>
        <th style="padding:8px 6px">流量诊断与建议</th>
        <th style="padding:8px 6px;text-align:right">操作</th>
      </tr>
    </thead>
    <tbody>
      ${books.map((b, i) => `
        <tr style="border-bottom:1px solid rgba(255,255,255,0.06)">
          <td style="padding:9px 6px;opacity:.6">${i + 1}</td>
          <td style="padding:9px 6px">
            <div style="font-weight:600">《${esc(b.title)}》</div>
            <div style="font-size:11px;opacity:.55">#${esc(b.bookId)} ${b.localSlug ? `<span style="color:#34D6A6">· 本地:${esc(b.localSlug)}</span>` : ''}</div>
          </td>
          <td style="padding:9px 6px">
            <span style="padding:2px 6px;border-radius:4px;font-size:11px;background:${b.status === '连载中' ? 'rgba(52,214,166,0.15);color:#34D6A6' : 'rgba(148,163,184,0.15);color:#cbd5e1'}">${esc(b.status)}</span>
            <div style="font-size:12px;margin-top:2px">${(b.words / 10000).toFixed(1)} 万字</div>
          </td>
          <td style="padding:9px 6px">
            <b style="font-size:15px;color:${b.dailyReaders >= 20 ? '#34D6A6' : (b.dailyReaders > 0 ? '#fff' : 'rgba(255,255,255,0.4)')}">${b.dailyReaders}</b>
            <div>${fmtIncr(b.dailyReadersIncr)}</div>
          </td>
          <td style="padding:9px 6px">
            <b style="font-size:14px;color:#60a5fa">${b.activeReaders14d}</b>
            <div>${fmtIncr(b.activeReadersIncr)}</div>
          </td>
          <td style="padding:9px 6px">
            <b style="color:${b.shelfDaily > 0 ? '#fbbf24' : 'rgba(255,255,255,0.4)'}">+${b.shelfDaily}</b>
            ${b.diagnosis?.shelfRate != null ? `<div style="font-size:11px;opacity:.7">转化 ${b.diagnosis.shelfRate}%</div>` : ''}
          </td>
          <td style="padding:9px 6px">
            <b style="color:${parseFloat(b.completionRate) >= 4 ? '#34D6A6' : '#e2e8f0'}">${esc(b.completionRate)}%</b>
          </td>
          <td style="padding:9px 6px">${b.score && b.score !== '0' ? `<b style="color:#fbbf24">${esc(b.score)}</b>` : '<span style="opacity:.4">--</span>'}</td>
          <td style="padding:9px 6px">
            ${b.totalIncome != null
              ? `<div><b style="color:#f472b6">¥${Number(b.yesterdayIncome || 0).toFixed(2)}</b></div><div style="font-size:11px;opacity:.65">累 ¥${Number(b.totalIncome || 0).toFixed(2)}</div>`
              : '<span style="opacity:.4">--</span>'}
          </td>
          <td style="padding:9px 6px;max-width:290px">
            <div style="font-size:12px;font-weight:600">${esc(b.diagnosis?.tier || '')} ${(b.diagnosis?.tags || []).map(t => `<span style="font-size:11px;padding:1px 5px;border-radius:4px;background:rgba(255,255,255,0.08);margin-left:4px">${esc(t)}</span>`).join('')}</div>
            <div style="font-size:11px;opacity:.75;margin-top:2px;line-height:1.35">${esc(b.diagnosis?.primaryAction || '')}</div>
          </td>
          <td style="padding:9px 6px;text-align:right;white-space:nowrap">
            <button class="btn tiny primary" data-td-bookid="${esc(b.bookId)}" data-td-slug="${esc(b.localSlug || '')}" data-td-title="${esc(b.title)}">🔍 深度诊断</button>
          </td>
        </tr>
      `).join('')}
    </tbody>
  </table>`;

  listEl.querySelectorAll('[data-td-bookid]').forEach(btn => {
    btn.addEventListener('click', () => {
      openTrafficDetail({
        bookId: btn.getAttribute('data-td-bookid'),
        slug: btn.getAttribute('data-td-slug') || '',
        title: btn.getAttribute('data-td-title') || '',
        profilePath: $('#tcProfile')?.value || tcData?.profilePath || '',
      });
    });
  });
}

async function openTrafficDetail({ bookId = '', slug = '', title = '', profilePath = '' } = {}) {
  tdCurTarget = { bookId, slug, title, profilePath };
  $('#tdBookTitle').textContent = title ? `《${title}》` : bookId;
  $('#trafficDetailModal').classList.remove('hidden');
  $('#tdErr').textContent = '';
  $('#tdBody').innerHTML = '';

  // 若本地已有缓存，先秒开展示
  if (slug) {
    try {
      const cached = await api('/api/traffic/book?book=' + encodeURIComponent(slug));
      if (cached && cached.cached && cached.overview) {
        tdRender(cached);
        $('#tdStatus').textContent = `⚡ 已加载本地缓存诊断（${(cached.fetchedAt || '').replace('T', ' ').slice(0, 19)}）· 点「🔄 重新采集最新数据」可拉取实时章节流失率与渠道数据`;
        return;
      }
    } catch {}
  }
  await tdRefresh();
}

async function tdRefresh() {
  if (!tdCurTarget) return;
  const btn = $('#tdRefreshBtn');
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在深度采集…'; }
  $('#tdErr').textContent = '';
  $('#tdStatus').textContent = '⏳ 正在采集 14天趋势、6大流量渠道占比、500章留存流失率曲线与互动爆点…';
  try {
    const days = Number($('#tdDays')?.value) || 14;
    const r = await api('/api/traffic/book', 'POST', {
      bookId: tdCurTarget.bookId,
      book: tdCurTarget.slug,
      profilePath: tdCurTarget.profilePath,
      days,
      includeIncome: true,
    });
    if (!r.ok) throw new Error(r.error || '深度流量采集失败');
    tdRender(r);
    $('#tdStatus').textContent = `✅ 深度诊断完成（${(r.fetchedAt || '').replace('T', ' ').slice(0, 19)}）${r.slug ? ' · 已同步写入 reviews/流量诊断报告.md' : ''}`;
  } catch (e) {
    $('#tdErr').textContent = '深度诊断失败：' + e.message;
    $('#tdStatus').textContent = '采集失败';
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = '🔄 重新采集最新数据'; }
  }
}

function tdRender(d) {
  const box = $('#tdBody');
  if (!box || !d || !d.overview) return;
  const ov = d.overview;
  const inc = d.income;
  const diag = d.diagnosis || {};
  const chs = d.channelBreakdown || [];
  const drops = d.chapterRetention?.topDropoffChapters || [];
  const engages = d.chapterEngagement?.topEngageChapters || [];
  const tr = d.trendSeries || { dates: [], dailyReaders: [], activeReaders: [], shelfAdds: [], comments: [] };

  $('#tdBookTitle').textContent = `《${ov.title || tdCurTarget?.title || d.bookId}》`;
  const cardCss = 'background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:10px 14px;flex:1;min-width:130px';

  const findingsHtml = (diag.findings || []).map(f => {
    const badge = f.level === 'good' ? '🟢' : (f.level === 'warn' ? '🟡' : '🔴');
    return `<div style="margin-bottom:6px;line-height:1.45">${badge} <b>【${esc(f.category)}】${esc(f.title)}</b>：<span style="opacity:.85">${esc(f.detail)}</span></div>`;
  }).join('');

  const actionsHtml = (diag.actions || []).length
    ? `<div style="margin-top:8px;padding-top:8px;border-top:1px dashed rgba(255,255,255,0.12)">
        <div style="font-weight:700;color:#34D6A6;margin-bottom:4px">🛠️ 建议立即执行的优化动作：</div>
        ${diag.actions.map((a, i) => `<div style="margin-bottom:4px;line-height:1.4">${i + 1}. ${esc(a)}</div>`).join('')}
      </div>`
    : '';

  const channelsHtml = chs.map(c => `
    <div style="margin-bottom:8px">
      <div style="display:flex;justify-content:space-between;font-size:12px;margin-bottom:3px">
        <span><b>${esc(c.name)}</b>（周期累计 ${c.sum} 人 · 最新单日 ${c.latest} 人）</span>
        <b>${c.sharePct}%</b>
      </div>
      <div style="height:8px;background:rgba(255,255,255,0.08);border-radius:4px;overflow:hidden">
        <div style="height:100%;width:${Math.min(100, c.sharePct)}%;background:linear-gradient(90deg,#34D6A6,#60a5fa)"></div>
      </div>
    </div>
  `).join('');

  const dropBanner = ov.officialDiagTitle
    ? `<div style="background:rgba(248,113,113,0.15);border:1px solid rgba(248,113,113,0.4);color:#fca5a5;padding:8px 12px;border-radius:8px;margin-bottom:8px;font-size:12px">
        ⚠️ <b>番茄官方掉点预警：${esc(ov.officialDiagTitle)}</b> —— ${esc(ov.officialDiagDetail)}
      </div>`
    : '';

  const dropsHtml = drops.length
    ? `<table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr style="border-bottom:1px solid rgba(255,255,255,0.12);text-align:left;opacity:.75">
          <th style="padding:6px">排名</th><th style="padding:6px">章节</th><th style="padding:6px">字数</th><th style="padding:6px">单章净流失</th><th style="padding:6px">相对流失率</th><th style="padding:6px">剩余留存</th>
        </tr></thead>
        <tbody>
          ${drops.map((c, i) => `<tr style="border-bottom:1px solid rgba(255,255,255,0.05)">
            <td style="padding:6px">#${i + 1}</td>
            <td style="padding:6px"><b>${esc(c.title)}</b> ${c.num <= 30 ? '<span style="color:#fbbf24;font-size:11px">[前30章关键期]</span>' : ''}</td>
            <td style="padding:6px">${c.words}</td>
            <td style="padding:6px;color:#f87171;font-weight:700">🔴 -${c.dropPoints ?? c.lossRate}%</td>
            <td style="padding:6px;color:#fca5a5">${c.relDropRate ?? '--'}%</td>
            <td style="padding:6px">${c.completionRate}%</td>
          </tr>`).join('')}
        </tbody>
      </table>`
    : `<div style="opacity:.6;font-size:12px;padding:10px 0">暂无章节流失率明细数据（样本量不足或新书统计中）</div>`;

  const engageHtml = engages.length
    ? `<table style="width:100%;border-collapse:collapse;font-size:12px">
        <thead><tr style="border-bottom:1px solid rgba(255,255,255,0.12);text-align:left;opacity:.75">
          <th style="padding:6px">排名</th><th style="padding:6px">章节</th><th style="padding:6px">段评</th><th style="padding:6px">章评</th><th style="padding:6px">催更</th><th style="padding:6px">总互动</th>
        </tr></thead>
        <tbody>
          ${engages.map((c, i) => `<tr style="border-bottom:1px solid rgba(255,255,255,0.05)">
            <td style="padding:6px">#${i + 1}</td>
            <td style="padding:6px"><b>${esc(c.title)}</b></td>
            <td style="padding:6px">${c.paraComments}</td>
            <td style="padding:6px">${c.chapComments}</td>
            <td style="padding:6px">${c.urgeCnt}</td>
            <td style="padding:6px;color:#34D6A6;font-weight:700">🔥 ${c.totalEngage}</td>
          </tr>`).join('')}
        </tbody>
      </table>`
    : `<div style="opacity:.6;font-size:12px;padding:10px 0">最近100章暂无明显评论/催更爆点记录</div>`;

  const trendRows = (tr.dates || []).map((dt, idx) => ({
    date: dt,
    uv: tr.dailyReaders?.[idx] ?? 0,
    act: tr.activeReaders?.[idx] ?? 0,
    shelf: tr.shelfAdds?.[idx] ?? 0,
    cmt: tr.comments?.[idx] ?? 0,
  })).reverse();

  box.innerHTML = `
    <div style="display:flex;gap:10px;flex-wrap:wrap;margin-bottom:12px">
      <div style="${cardCss}"><div style="font-size:12px;opacity:.7">昨日阅读 UV</div><div style="font-size:20px;font-weight:700;color:#34D6A6">${ov.dailyReaders} <span style="font-size:12px;font-weight:400">(${esc(ov.dailyReadersIncr)}%)</span></div></div>
      <div style="${cardCss}"><div style="font-size:12px;opacity:.7">14日在读人数</div><div style="font-size:20px;font-weight:700;color:#60a5fa">${ov.activeReaders14d}</div></div>
      <div style="${cardCss}"><div style="font-size:12px;opacity:.7">单日加书架 / 转化率</div><div style="font-size:20px;font-weight:700;color:#fbbf24">+${ov.shelfDaily} <span style="font-size:12px;font-weight:400">(${diag.shelfConvPct ?? '--'}%)</span></div></div>
      <div style="${cardCss}"><div style="font-size:12px;opacity:.7">整体读完率 / 第3章留存</div><div style="font-size:20px;font-weight:700">${esc(ov.completionRate)}% <span style="font-size:12px;font-weight:400;opacity:.75">/ ${ov.golden3Retention ?? '--'}%</span></div></div>
      <div style="${cardCss}"><div style="font-size:12px;opacity:.7">昨日收益 / 累计稿费</div><div style="font-size:20px;font-weight:700;color:#f472b6">${inc ? `¥${inc.yesterdayIncome.toFixed(2)}` : '--'} <span style="font-size:12px;font-weight:400;opacity:.8">${inc ? `/ ¥${inc.totalIncome.toFixed(0)}` : ''}</span></div></div>
    </div>

    <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.09);border-radius:10px;padding:12px 14px;margin-bottom:12px;font-size:13px">
      <div style="font-weight:700;margin-bottom:8px;font-size:14px">🩺 智能流量与留存诊断结论</div>
      ${findingsHtml}
      ${actionsHtml}
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px;margin-bottom:12px">
      <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:12px 14px">
        <div style="font-weight:700;margin-bottom:10px">🧭 6大流量渠道构成（近 ${tr.dates.length} 天）</div>
        ${channelsHtml}
      </div>
      <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:12px 14px;max-height:240px;overflow-y:auto">
        <div style="font-weight:700;margin-bottom:8px">📅 每日流量趋势明细</div>
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead><tr style="border-bottom:1px solid rgba(255,255,255,0.12);text-align:left;opacity:.75">
            <th style="padding:4px">日期</th><th style="padding:4px">阅读UV</th><th style="padding:4px">14日在读</th><th style="padding:4px">加书架</th><th style="padding:4px">评论</th>
          </tr></thead>
          <tbody>
            ${trendRows.map(r => `<tr style="border-bottom:1px solid rgba(255,255,255,0.05)">
              <td style="padding:4px">${esc(r.date)}</td>
              <td style="padding:4px;font-weight:600;color:#34D6A6">${r.uv}</td>
              <td style="padding:4px;color:#60a5fa">${r.act}</td>
              <td style="padding:4px;color:#fbbf24">+${r.shelf}</td>
              <td style="padding:4px">${r.cmt}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:12px">
      <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:12px 14px">
        <div style="font-weight:700;margin-bottom:8px">🔴 章节流失率 Top 毒点定位（优先修文列表）</div>
        ${dropBanner}
        ${dropsHtml}
      </div>
      <div style="background:rgba(255,255,255,0.03);border:1px solid rgba(255,255,255,0.08);border-radius:10px;padding:12px 14px">
        <div style="font-weight:700;margin-bottom:8px">🔥 读者互动最高 Top 爆点章节（爽点范本）</div>
        ${engageHtml}
      </div>
    </div>
  `;
}

$('#btnTrafficCenter')?.addEventListener('click', openTrafficCenter);
$('#tcRefreshBtn')?.addEventListener('click', tcRefresh);
$('#tcClose')?.addEventListener('click', () => $('#trafficCenterModal').classList.add('hidden'));
$('#tcFilter')?.querySelectorAll('.seg-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    $('#tcFilter').querySelectorAll('.seg-btn').forEach(b => b.classList.remove('on'));
    btn.classList.add('on');
    tcCurFilter = btn.getAttribute('data-filter') || 'all';
    tcRender();
  });
});

$('#btnBookTraffic')?.addEventListener('click', () => {
  if (!CUR) return;
  const bookId = CUR.publish?.bookId || CUR.fanqie?.bookId || '';
  const profilePath = CUR.publish?.profilePath || '';
  openTrafficDetail({ bookId, slug: CUR.slug, title: CUR.title, profilePath });
});
$('#tdRefreshBtn')?.addEventListener('click', tdRefresh);
$('#tdDays')?.addEventListener('change', tdRefresh);
$('#tdClose')?.addEventListener('click', () => $('#trafficDetailModal').classList.add('hidden'));
$('#tdOpenNameExp')?.addEventListener('click', () => {
  const slug = tdCurTarget?.slug || CUR?.slug;
  const lb = slug ? (STATE.books || []).find(x => x.slug === slug) : CUR;
  if (!lb) { toast('该作品尚未导入本地书架，请先导入后再开多书名实验'); return; }
  $('#trafficDetailModal').classList.add('hidden');
  $('#trafficCenterModal').classList.add('hidden');
  openNameExp(lb);
});
$('#cvSave').addEventListener('click', async () => {
  if (!CUR) return; $('#cvSave').disabled = true; $('#cvErr').textContent = '保存中…';
  try { await api('/api/book/save-cover', 'POST', { book: CUR.slug, dataUrl: $('#cvCanvas').toDataURL('image/png') }); $('#coverModal').classList.add('hidden'); toast('封面已保存到书目录 cover.png'); }
  catch (e) { $('#cvErr').textContent = '失败：' + e.message; } finally { $('#cvSave').disabled = false; }
});

$('#btnSend').addEventListener('click', sendInstr);
$('#sendInput').addEventListener('keydown', e => { if (e.key === 'Enter') sendInstr(); });
async function sendInstr() {
  const v = $('#sendInput').value.trim(); if (!v || !CUR) return;
  const btn = $('#btnSend'); btn.disabled = true;
  try {
    const r = await api('/api/send', 'POST', { book: CUR.slug, task: v, model: $('#writeModel').value });
    $('#sendInput').value = '';
    if (r.mode === 'switched') { setWriting(true); openStream(CUR.slug); toast(`已切到 ${modelName(r.model)} → 停旧窗口并用新模型重开续写`); }
    else if (r.mode === 'resumed') { setWriting(true); openStream(CUR.slug); toast('会话已停止 → 已重新打开 Unterm 并带着这条指令继续写作'); }
    else toast('已穿插指令');
  } catch (e) { toast(e.message); }
  finally { btn.disabled = false; }
}

// ---------- SSE 实时镜像 + 日志 ----------
function openStream(slug) {
  closeStream();
  STREAM = new EventSource(`${API}/api/stream?book=${encodeURIComponent(slug)}`);
  STREAM.addEventListener('screen', e => {
    const m = $('#mirror'); const atBottom = m.scrollTop + m.clientHeight >= m.scrollHeight - 30;
    m.textContent = JSON.parse(e.data).text || '';
    if (atBottom) m.scrollTop = m.scrollHeight;
  });
  STREAM.addEventListener('log', e => appendLog(JSON.parse(e.data)));
  STREAM.addEventListener('stopped', () => { STOP_DRAINING = false; $('#btnStop').textContent = '■ 停止'; setWriting(false); closeStream(); toast('当前批次已完成 → 已自动关闭窗口'); });
  STREAM.onerror = () => {};
}
function closeStream() { if (STREAM) { STREAM.close(); STREAM = null; } }
// ---------- 审稿/审核确认门动作条 ----------
function hideReviewBar() {
  $('#reviewBar').classList.add('hidden');
  // 拍板条收起来：还在写就把任务条还给「写作中」，真停了才整条收掉
  if (TASK.kind === 'review') { if (WRITING) taskStartWrite(); else taskEnd('review'); }
}
async function showReviewBar() {
  if (!CUR) return;
  try {
    const p = await api('/api/book/pending?book=' + encodeURIComponent(CUR.slug));
    if (!p.pending) { hideReviewBar(); return; }
    const batch = p.kind === 'batch-review';
    if (batch) {
      // 逐批审核：本批写完，等用户批准/给要求/停止
      $('#rbTitle').textContent = `本批已写完，待你审核（${p.scope || ''}）`;
      $('#rbFile').textContent = '';
      $('#rbCritique').textContent = '可在右侧实时镜像 / 阅读台查看本批内容。满意就「批准并继续」；想左右剧情就写下要求再「按我的要求继续」。';
      $('#rbReq').classList.remove('hidden');
      $('#rbActionsOutline').classList.add('hidden');
      $('#rbActionsBatch').classList.remove('hidden');
    } else {
      // 大纲审稿确认门 —— 逐条勾选
      const items = Array.isArray(p.items) ? p.items : [];
      $('#rbTitle').textContent = items.length ? `主编审稿：${items.length} 条意见，你来挑（${p.scope || ''}）` : `审稿意见待确认（${p.scope || ''}）`;
      $('#rbFile').textContent = p.file ? ' · reviews/' + p.file : '';
      renderReviewItems(items);
      // 有分条 → 显示勾选列表、隐藏整段原文；没有分条 → 退回显示整段
      if (items.length) { $('#rbItems').classList.remove('hidden'); $('#rbCritique').classList.add('hidden'); }
      else { $('#rbItems').classList.add('hidden'); $('#rbCritique').classList.remove('hidden'); $('#rbCritique').textContent = p.critique || '（详见 reviews 文件）'; }
      $('#rbReq').classList.add('hidden');
      $('#rbActionsBatch').classList.add('hidden');
      $('#rbActionsOutline').classList.remove('hidden');
    }
    // 待拍板也是一档"当前在跑的事"：登进任务条，停止就是 rbStop 那个停。
    // 大纲确认门没有"停"这一说（只有采纳/跳过），onStop 留空 → 任务条上的停止自动置灰。
    taskStart({
      kind: 'review',
      label: batch ? '待你拍板：本批已写完' : '待你确认：主编审稿意见',
      text: p.scope || '',
      onStop: batch ? batchStop : null,
    });
    $('#reviewBar').classList.remove('hidden');
  } catch {}
}
// 渲染可勾选的审稿意见（硬伤/隐患默认勾、建议默认不勾；文本可手改）
function renderReviewItems(items) {
  const box = $('#rbItems'); box.innerHTML = '';
  const badge = { 硬伤: 'crit', 隐患: 'warn', 建议: 'tip' };
  items.forEach((it, i) => {
    const on = it.severity !== '建议';   // 硬伤/隐患默认采纳
    const row = el('div', 'rb-item');
    row.innerHTML =
      `<label class="rb-chk"><input type="checkbox" ${on ? 'checked' : ''} data-i="${i}"/>` +
      `<span class="rb-sev ${badge[it.severity] || 'tip'}">${esc(it.severity || '建议')}</span></label>` +
      `<textarea class="rb-item-text" rows="2" data-i="${i}">${esc(it.text || '')}</textarea>`;
    box.appendChild(row);
  });
}
function collectSelectedItems() {
  const picked = [];
  $('#rbItems').querySelectorAll('.rb-item').forEach(row => {
    const cb = row.querySelector('input[type=checkbox]');
    const ta = row.querySelector('.rb-item-text');
    if (cb && cb.checked && ta && ta.value.trim()) picked.push({ text: ta.value.trim() });
  });
  return picked;
}
async function reviewDecision(apply) {
  if (!CUR) return;
  $('#rbApply').disabled = $('#rbSkip').disabled = true;
  try {
    const hasItems = !$('#rbItems').classList.contains('hidden');
    if (apply && hasItems) {
      const items = collectSelectedItems();
      if (!items.length) { toast('至少勾一条，或点「全部跳过」'); return; }
      await api('/api/book/review-decision', 'POST', { book: CUR.slug, items });
      hideReviewBar(); toast(`已挑定 ${items.length} 条 → 作者只按这几条修订`);
    } else if (apply) {
      await api('/api/book/review-decision', 'POST', { book: CUR.slug, apply: true });
      hideReviewBar(); toast('已采纳全部 → 作者据意见修订大纲');
    } else {
      // 跳过：有分条时明确传空 items，避免后端误判
      await api('/api/book/review-decision', 'POST', hasItems ? { book: CUR.slug, items: [] } : { book: CUR.slug, apply: false });
      hideReviewBar(); toast('已跳过 → 不改大纲，继续');
    }
  } catch (e) { toast(e.message); }
  finally { $('#rbApply').disabled = $('#rbSkip').disabled = false; }
}
$('#rbApply').addEventListener('click', () => reviewDecision(true));
$('#rbSkip').addEventListener('click', () => reviewDecision(false));
// 逐批审核裁决：批准继续 / 按要求继续 / 停止
async function batchContinue(withReq) {
  if (!CUR) return;
  const requirements = withReq ? $('#rbReq').value.trim() : '';
  if (withReq && !requirements) { toast('请先写下你对下一批的要求'); $('#rbReq').focus(); return; }
  const btns = ['#rbContinue', '#rbContinueReq', '#rbStop'].map(s => $(s));
  btns.forEach(b => b.disabled = true);
  try {
    await api('/api/book/review-continue', 'POST', { book: CUR.slug, requirements });
    $('#rbReq').value = ''; hideReviewBar();
    toast(requirements ? '已下达本批要求 → 继续写' : '已批准 → 继续写下一批');
  } catch (e) { toast(e.message); }
  finally { btns.forEach(b => b.disabled = false); }
}
async function batchStop() {
  if (!CUR) return;
  const btns = ['#rbContinue', '#rbContinueReq', '#rbStop'].map(s => $(s));
  btns.forEach(b => b.disabled = true);
  try {
    await api('/api/book/review-continue', 'POST', { book: CUR.slug, stop: true });
    hideReviewBar(); setWriting(false); closeStream();
    toast('已停止 → 不再续写，关闭窗口');
  } catch (e) { toast(e.message); }
  finally { btns.forEach(b => b.disabled = false); }
}
$('#rbContinue').addEventListener('click', () => batchContinue(false));
$('#rbContinueReq').addEventListener('click', () => batchContinue(true));
$('#rbStop').addEventListener('click', () => taskStopVia('review', batchStop));
function appendLog(e) {
  if (e.kind === 'pending-review' || e.kind === 'pending-batch') showReviewBar();   // 待确认/待审核 → 弹动作条
  const feed = $('#logFeed');
  const cls = 'log-line ' + (e.source === 'autopilot' ? 'autopilot ' : '') + (e.level || 'info');
  const tag = e.level === 'act' ? '●' : e.level === 'warn' ? '▲' : e.level === 'error' ? '✖' : '○';
  const line = el('div', cls, `<span class="tag">${tag}</span><span class="msg">${esc(e.msg)}</span>`);
  feed.appendChild(line);
  if (e.msg && /token/i.test(e.msg)) {}
  feed.scrollTop = feed.scrollHeight;
  // 任务条上的"跑到哪"就用最新这行日志；优雅停止中别覆盖掉那句提示
  if (TASK.kind === 'write' && !STOP_DRAINING && e.msg) taskProgress({ text: e.msg });
  while (feed.childNodes.length > 400) feed.removeChild(feed.firstChild);
  // 顺带刷新 token 徽章
  if (CUR) api('/api/usage').then(u => { const t = u.books?.[CUR.slug]?.total; if (t) $('#writeTokens').textContent = 'tokens ' + fmtTok(t); }).catch(() => {});
}

// ---------- 阅读 / 工作台 ----------
let RD_BOOK = null, RD_REL = null, RD_RAW = '';
function mdInline(s) { return esc(s).replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/`([^`]+)`/g, '<code>$1</code>'); }
function mdToHtml(md) {
  const lines = String(md || '').split(/\r?\n/); let html = '', i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (/^\s*\|.*\|\s*$/.test(l) && i + 1 < lines.length && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1])) {
      const head = l.split('|').slice(1, -1).map(c => c.trim()); i += 2; const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { rows.push(lines[i].split('|').slice(1, -1).map(c => c.trim())); i++; }
      html += '<table><thead><tr>' + head.map(c => '<th>' + mdInline(c) + '</th>').join('') + '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(c => '<td>' + mdInline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>'; continue;
    }
    const h = l.match(/^(#{1,4})\s+(.*)$/);
    if (h) { html += '<h' + h[1].length + '>' + mdInline(h[2]) + '</h' + h[1].length + '>'; i++; continue; }
    if (/^\s*>\s?/.test(l)) { html += '<blockquote>' + mdInline(l.replace(/^\s*>\s?/, '')) + '</blockquote>'; i++; continue; }
    if (/^\s*[-*]\s+/.test(l)) { const items = []; while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) { items.push('<li>' + mdInline(lines[i].replace(/^\s*[-*]\s+/, '')) + '</li>'); i++; } html += '<ul>' + items.join('') + '</ul>'; continue; }
    if (/^\s*---+\s*$/.test(l)) { html += '<hr>'; i++; continue; }
    if (l.trim() === '') { i++; continue; }
    html += '<p>' + mdInline(l) + '</p>'; i++;
  }
  return html;
}
let RD_FLAT_CHAPS = []; // 扁平化全书章节列表 [{rel, num, name, vol, chars, kb}]
let RD_TREE = null;

function loadReaderPrefs() {
  try {
    return JSON.parse(localStorage.getItem('ns_reader_prefs') || '{}') || {};
  } catch { return {}; }
}
function saveReaderPrefs(patch) {
  try {
    const cur = { ...loadReaderPrefs(), ...patch };
    localStorage.setItem('ns_reader_prefs', JSON.stringify(cur));
    applyReaderPrefs(cur);
  } catch {}
}
function applyReaderPrefs(prefs = loadReaderPrefs()) {
  const viewRead = $('#view-read');
  const main = $('#rdMain') || document.querySelector('#view-read .rd-main');
  const content = $('#rdContent');
  if (!main) return;
  const theme = prefs.theme || 'sepia';
  const font = prefs.font || 'sans';
  const size = Math.min(30, Math.max(13, Number(prefs.size) || 19));
  const width = prefs.width || 'full';
  if (viewRead) viewRead.dataset.theme = theme;
  main.dataset.theme = theme;
  main.dataset.font = font;
  main.dataset.width = width;
  if (content) content.style.setProperty('--rd-font-size', size + 'px');
  const lbl = $('#rdFontSizeLabel'); if (lbl) lbl.textContent = size + 'px';
  const fontNames = { sans: '雅黑', kaiti: '楷书', serif: '宋刻' };
  const fBtn = $('#rdFontBtn'); if (fBtn) fBtn.textContent = '字体：' + (fontNames[font] || '雅黑');
  document.querySelectorAll('.rd-theme-pill').forEach(b => b.classList.toggle('active', b.dataset.rdTheme === theme));
  document.querySelectorAll('.rd-layout-pill[data-rd-width]').forEach(b => b.classList.toggle('active', b.dataset.rdWidth === width));
}

function getBookReadMemory(slug) {
  try { return JSON.parse(localStorage.getItem('ns_read_mem_' + slug) || '{}') || {}; } catch { return {}; }
}
function setBookReadMemory(slug, patch) {
  if (!slug) return;
  try {
    const cur = { ...getBookReadMemory(slug), ...patch, t: Date.now() };
    localStorage.setItem('ns_read_mem_' + slug, JSON.stringify(cur));
  } catch {}
}

function chapterToHtml(txt, rel = RD_REL) {
  const raw = String(txt || '').trim();
  if (!raw) return '<div class="rd-empty">（空）</div>';
  const paras = raw.split(/\n\s*\n|\n/).map(p => p.trim()).filter(Boolean);
  const chMeta = RD_FLAT_CHAPS.find(c => c.rel === rel);
  let titleText = '';
  let volText = '';
  if (chMeta) {
    titleText = (chMeta.num ? `第 ${chMeta.num} 章 ` : '') + (chMeta.name || '');
    volText = chMeta.vol || '';
  } else if (rel && /^chapters\//.test(rel)) {
    const parts = rel.split('/');
    volText = parts[1] || '';
    const base = (parts[2] || '').replace(/\.txt$/i, '');
    const m = base.match(/^(\d+)[_\-\s]*(.*)$/);
    titleText = m ? `第 ${parseInt(m[1], 10)} 章 ${m[2]}` : base;
  }
  // 如果正文第一段刚好重复了章节标题，剥掉以免出现两次标题
  if (paras.length > 1 && /^第\s*[0-9零一二三四五六七八九十百千万]+\s*章/.test(paras[0]) && paras[0].length < 42) {
    if (!titleText) titleText = paras[0];
    paras.shift();
  }
  const charCount = raw.replace(/\s+/g, '').length;
  const readMins = Math.max(1, Math.round(charCount / 450));
  const idx = RD_FLAT_CHAPS.findIndex(c => c.rel === rel);
  const prevCh = idx > 0 ? RD_FLAT_CHAPS[idx - 1] : null;
  const nextCh = (idx >= 0 && idx < RD_FLAT_CHAPS.length - 1) ? RD_FLAT_CHAPS[idx + 1] : null;

  let headerHtml = '';
  if (titleText) {
    headerHtml = `<header class="rd-chap-head">`
      + `<h1 class="rd-chap-title">${esc(titleText)}</h1>`
      + `<div class="rd-chap-meta">`
      + (volText ? `<span>📚 ${esc(volText)}</span>` : '')
      + `<span>🖋️ ${charCount.toLocaleString()} 字</span>`
      + `<span>⏱️ 约 ${readMins} 分钟</span>`
      + (RD_FLAT_CHAPS.length ? `<span>📍 ${idx + 1} / ${RD_FLAT_CHAPS.length} 章</span>` : '')
      + `</div></header>`;
  }

  const bodyHtml = paras.map(p => {
    const isDlg = /^[“"「『]/.test(p);
    return `<p class="${isDlg ? 'rd-dlg' : ''}">${esc(p)}</p>`;
  }).join('');

  let footHtml = '';
  if (idx >= 0) {
    const prevLbl = prevCh ? `← 上一章：第${prevCh.num || ''}章 ${prevCh.name}` : '已是第一章';
    const nextLbl = nextCh ? `下一章：第${nextCh.num || ''}章 ${nextCh.name} →` : '已是最新章';
    footHtml = `<footer class="rd-chap-foot">`
      + `<button type="button" class="rd-turn-btn" data-turn-rel="${prevCh ? esc(prevCh.rel) : ''}" ${prevCh ? '' : 'disabled'}>${esc(prevLbl)}</button>`
      + `<button type="button" class="rd-turn-btn rd-turn-toc" data-turn-toc="1">📑 目录</button>`
      + `<button type="button" class="rd-turn-btn primary" data-turn-rel="${nextCh ? esc(nextCh.rel) : ''}" ${nextCh ? '' : 'disabled'}>${esc(nextLbl)}</button>`
      + `</footer>`;
  }

  return headerHtml + bodyHtml + footHtml;
}

function updateChapterTurnButtons() {
  const idx = RD_FLAT_CHAPS.findIndex(c => c.rel === RD_REL);
  const prevCh = idx > 0 ? RD_FLAT_CHAPS[idx - 1] : null;
  const nextCh = (idx >= 0 && idx < RD_FLAT_CHAPS.length - 1) ? RD_FLAT_CHAPS[idx + 1] : null;
  const prevBtn = $('#rdPrevChap');
  const nextBtn = $('#rdNextChap');
  if (prevBtn) {
    prevBtn.disabled = !prevCh;
    prevBtn.title = prevCh ? `上一章：第${prevCh.num}章 ${prevCh.name} (快捷键 ←)` : '已是第一章';
  }
  if (nextBtn) {
    nextBtn.disabled = !nextCh;
    nextBtn.title = nextCh ? `下一章：第${nextCh.num}章 ${nextCh.name} (快捷键 →)` : '已是最新章';
  }
}

async function openReader(book, { autoLoad = true } = {}) {
  RD_BOOK = book; RD_REL = null; RD_RAW = ''; RD_FLAT_CHAPS = []; RD_TREE = null;
  document.querySelectorAll('.view').forEach(v => v.classList.add('hidden'));
  document.querySelectorAll('.nav-item').forEach(n => n.classList.remove('active'));
  $('#view-read').classList.remove('hidden');
  document.body.classList.add('in-reader');
  applyReaderPrefs();
  $('#rdTitle').textContent = '《' + book.title + '》';
  $('#rdFileName').textContent = '加载中…'; $('#rdContent').innerHTML = '<div class="rd-empty">加载中…</div>'; $('#rdNav').innerHTML = '';
  exitEdit(); $('#rdEdit').classList.add('hidden');
  $('#rdRewrite') && $('#rdRewrite').classList.add('hidden');
  $('#rdAdopt') && $('#rdAdopt').classList.add('hidden');
  $('#rdDelete') && $('#rdDelete').classList.add('hidden');
  $('#rdDelReview') && $('#rdDelReview').classList.add('hidden');
  $('#rdDelReviewAll') && $('#rdDelReviewAll').classList.add('hidden');
  updateChapterTurnButtons();
  try {
    const t = await api('/api/book/files?book=' + encodeURIComponent(book.slug));
    RD_TREE = t;
    RD_FLAT_CHAPS = [];
    for (const v of (t.volumes || [])) {
      for (const c of (v.chapters || [])) {
        RD_FLAT_CHAPS.push({ ...c, vol: v.vol });
      }
    }
    renderReaderNav(t);
    const pg = t.progress || {};
    $('#rdProgress').textContent = `${pg.status || '连载中'} · 卷${pg.vol || '?'}${pg.totalVol ? '/' + pg.totalVol : ''} · ${pg.chapters || 0}${pg.target ? '/' + pg.target : ''}章${pg.pct ? ' · ' + pg.pct + '%' : ''} · ${pg.kb || 0}KB${pg.dupCount ? ' · ⚠️' + pg.dupCount + '处重名' : ''}`;
    if (autoLoad) {
      const mem = getBookReadMemory(book.slug);
      const allRels = new Set([
        ...RD_FLAT_CHAPS.map(c => c.rel),
        ...(t.meta || []).map(m => m.rel),
        ...(t.outlines || []).map(o => o.rel),
        ...(t.reviews || []).map(r => r.rel),
      ]);
      const targetRel = (mem.rel && allRels.has(mem.rel))
        ? mem.rel
        : (RD_FLAT_CHAPS[0]?.rel || t.meta?.[0]?.rel || t.outlines?.[0]?.rel || null);
      if (targetRel) {
        await loadReaderFile(targetRel, { restoreScroll: mem.rel === targetRel ? mem.scroll : 0 });
      } else {
        $('#rdFileName').textContent = '选择左侧任意文件阅读';
        $('#rdContent').innerHTML = '<div class="rd-empty">📖 从左侧选 设定圣经 / 大纲 / 章节 / 审稿报告 来读</div>';
      }
    }
  } catch (e) { $('#rdContent').innerHTML = '<div class="rd-empty">加载失败：' + esc(e.message) + '</div>'; }
}
function fmtWordBadge(chars, kb) {
  if (chars && chars > 0) {
    return chars >= 1000 ? (chars / 1000).toFixed(1) + 'k字' : chars + '字';
  }
  return (kb || 0) + 'K';
}
function rdNavItem(rel, label, kb, chars = 0) {
  return `<a class="rd-item" data-rel="${esc(rel)}" title="${esc(label)}"><span class="rd-lbl">${esc(label)}</span><span class="rd-kb">${esc(fmtWordBadge(chars, kb))}</span></a>`;
}
function renderReaderNav(t) {
  let h = `<div class="rd-nav-tools">`
    + `<input type="search" class="rd-search" id="rdSearchInput" placeholder="🔍 搜章号 / 章名 / 设定…" />`
    + `<div class="rd-quick-jumps">`
    + (RD_FLAT_CHAPS.length ? `<span class="rd-qbtn" data-qjump="${esc(RD_FLAT_CHAPS[0].rel)}" title="跳到第一章">首章</span>` : '')
    + (RD_FLAT_CHAPS.length > 1 ? `<span class="rd-qbtn" data-qjump="${esc(RD_FLAT_CHAPS[RD_FLAT_CHAPS.length - 1].rel)}" title="跳到最新一章">最新章(${RD_FLAT_CHAPS.length})</span>` : '')
    + (t.meta?.length ? `<span class="rd-qbtn" data-qjump="${esc(t.meta[0].rel)}" title="查看设定圣经">圣经</span>` : '')
    + (t.outlines?.length ? `<span class="rd-qbtn" data-qjump="${esc(t.outlines[t.outlines.length - 1].rel)}" title="查看最新分章大纲">大纲</span>` : '')
    + `</div></div><div id="rdNavList">`;
  if (t.dups?.length) {
    h += `<div class="rd-dup"><div class="rd-dup-t">⚠️ ${t.dups.length} 个重复章名（应全书唯一）</div>` +
      t.dups.map(d => `<div class="rd-dup-row"><b>${esc(d.name)}</b>${d.files.map(f => `<a class="rd-item dup" data-rel="${esc('chapters/' + f)}">${esc(f)}</a>`).join('')}</div>`).join('') +
      '</div>';
  }
  if (t.meta?.length) h += '<div class="rd-gtitle">设定</div>' + t.meta.map(m => rdNavItem(m.rel, m.label, m.kb, m.chars)).join('');
  if (t.outlines?.length) h += '<div class="rd-gtitle">大纲</div>' + t.outlines.map(o => rdNavItem(o.rel, o.name, o.kb, o.chars)).join('');
  if (t.volumes?.length) {
    h += '<div class="rd-gtitle">章节</div>';
    for (const v of t.volumes) h += `<details class="rd-vol"${t.volumes.length <= 3 ? ' open' : ''}><summary>${esc(v.vol)} (${v.chapters.length})</summary>${v.chapters.map(c => rdNavItem(c.rel, (c.num ? '第' + c.num + '章 ' : '') + c.name, c.kb, c.chars)).join('')}</details>`;
  }
  if (t.reviews?.length) h += '<div class="rd-gtitle">审稿 / 复检</div>' + t.reviews.map(r => rdNavItem(r.rel, r.name, r.kb, r.chars)).join('');
  h += '</div>';
  $('#rdNav').innerHTML = h || '<div class="rd-empty">（暂无内容）</div>';
  $('#rdNav').querySelectorAll('[data-rel]').forEach(el => el.addEventListener('click', () => loadReaderFile(el.dataset.rel)));
  $('#rdNav').querySelectorAll('[data-qjump]').forEach(el => el.addEventListener('click', () => loadReaderFile(el.dataset.qjump)));
  const sInput = $('#rdSearchInput');
  if (sInput) {
    sInput.addEventListener('input', () => {
      const q = sInput.value.trim().toLowerCase();
      $('#rdNav').querySelectorAll('.rd-item').forEach(item => {
        const match = !q || item.textContent.toLowerCase().includes(q) || (item.dataset.rel || '').toLowerCase().includes(q);
        item.classList.toggle('hidden', !match);
      });
      if (q) {
        $('#rdNav').querySelectorAll('details.rd-vol').forEach(d => {
          const hasVisible = d.querySelector('.rd-item:not(.hidden)');
          d.classList.toggle('hidden', !hasVisible);
          if (hasVisible) d.open = true;
        });
      } else {
        $('#rdNav').querySelectorAll('details.rd-vol').forEach(d => d.classList.remove('hidden'));
      }
    });
  }
}
async function loadReaderFile(rel, { restoreScroll = 0 } = {}) {
  RD_REL = rel; exitEdit();
  let activeEl = null;
  $('#rdNav').querySelectorAll('.rd-item').forEach(el => {
    const isAct = el.dataset.rel === rel;
    el.classList.toggle('active', isAct);
    if (isAct) activeEl = el;
  });
  if (activeEl) {
    const parentVol = activeEl.closest('details.rd-vol');
    if (parentVol) parentVol.open = true;
    try { activeEl.scrollIntoView({ block: 'nearest' }); } catch {}
  }
  updateChapterTurnButtons();
  const chMeta = RD_FLAT_CHAPS.find(c => c.rel === rel);
  $('#rdFileName').textContent = chMeta ? `${chMeta.vol} · 第${chMeta.num}章 ${chMeta.name}` : rel;
  $('#rdContent').innerHTML = '<div class="rd-empty">加载中…</div>';
  $('#rdEdit').classList.remove('hidden');
  // 只有【章节正文】能重写；设定圣经/大纲/审稿报告走「编辑」就行
  $('#rdRewrite') && $('#rdRewrite').classList.toggle('hidden', !rdIsChapter(rel));
  $('#rdAdopt') && $('#rdAdopt').classList.toggle('hidden', !rdIsChapter(rel));
  $('#rdDelete') && $('#rdDelete').classList.toggle('hidden', !rdIsChapter(rel));
  $('#rdDelReview') && $('#rdDelReview').classList.toggle('hidden', !rdIsReview(rel));
  $('#rdDelReviewAll') && $('#rdDelReviewAll').classList.toggle('hidden', !rdIsReview(rel));
  try {
    const r = await api('/api/book/read?book=' + encodeURIComponent(RD_BOOK.slug) + '&rel=' + encodeURIComponent(rel));
    RD_RAW = r.content || '';
    $('#rdContent').innerHTML = /\.md$/i.test(rel) ? mdToHtml(RD_RAW) : chapterToHtml(RD_RAW, rel);
    $('#rdContent').querySelectorAll('[data-turn-rel]').forEach(btn => {
      btn.addEventListener('click', () => { if (btn.dataset.turnRel) loadReaderFile(btn.dataset.turnRel); });
    });
    $('#rdContent').querySelectorAll('[data-turn-toc]').forEach(btn => {
      btn.addEventListener('click', () => $('#reader')?.classList.toggle('nav-collapsed'));
    });
    const cBox = $('#rdContent');
    if (restoreScroll && restoreScroll > 0 && cBox.scrollHeight > cBox.clientHeight) {
      cBox.scrollTop = Math.round(restoreScroll * (cBox.scrollHeight - cBox.clientHeight));
    } else {
      cBox.scrollTop = 0;
    }
    setBookReadMemory(RD_BOOK?.slug, { rel, scroll: 0 });
    updateReaderScrollProgress();
  } catch (e) { $('#rdContent').innerHTML = '<div class="rd-empty">读取失败：' + esc(e.message) + '</div>'; }
}

function updateReaderScrollProgress() {
  const cBox = $('#rdContent');
  const fill = $('#rdScrollFill');
  if (!cBox || !fill) return;
  const max = cBox.scrollHeight - cBox.clientHeight;
  const ratio = max > 0 ? Math.min(1, Math.max(0, cBox.scrollTop / max)) : 1;
  fill.style.width = Math.round(ratio * 100) + '%';
  if (RD_BOOK && RD_REL) setBookReadMemory(RD_BOOK.slug, { rel: RD_REL, scroll: Math.round(ratio * 1000) / 1000 });
}

$('#rdContent')?.addEventListener('scroll', updateReaderScrollProgress, { passive: true });
$('#rdPrevChap')?.addEventListener('click', () => {
  const idx = RD_FLAT_CHAPS.findIndex(c => c.rel === RD_REL);
  if (idx > 0) loadReaderFile(RD_FLAT_CHAPS[idx - 1].rel);
});
$('#rdNextChap')?.addEventListener('click', () => {
  const idx = RD_FLAT_CHAPS.findIndex(c => c.rel === RD_REL);
  if (idx >= 0 && idx < RD_FLAT_CHAPS.length - 1) loadReaderFile(RD_FLAT_CHAPS[idx + 1].rel);
});
document.querySelectorAll('.rd-theme-pill').forEach(btn => {
  btn.addEventListener('click', () => saveReaderPrefs({ theme: btn.dataset.rdTheme }));
});
document.querySelectorAll('.rd-layout-pill[data-rd-width]').forEach(btn => {
  btn.addEventListener('click', () => saveReaderPrefs({ width: btn.dataset.rdWidth }));
});
$('#rdFontBtn')?.addEventListener('click', () => {
  const cur = loadReaderPrefs().font || 'sans';
  const order = ['sans', 'kaiti', 'serif'];
  const next = order[(order.indexOf(cur) + 1) % order.length];
  saveReaderPrefs({ font: next });
});
$('#rdFontDec')?.addEventListener('click', () => {
  const cur = Number(loadReaderPrefs().size) || 19;
  saveReaderPrefs({ size: Math.max(13, cur - 1) });
});
$('#rdFontInc')?.addEventListener('click', () => {
  const cur = Number(loadReaderPrefs().size) || 19;
  saveReaderPrefs({ size: Math.min(30, cur + 1) });
});
document.addEventListener('keydown', (e) => {
  const viewRead = $('#view-read');
  if (!viewRead || viewRead.classList.contains('hidden')) return;
  const tag = (e.target && e.target.tagName) ? e.target.tagName.toLowerCase() : '';
  if (tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable) return;
  if (document.querySelector('.modal:not(.hidden)')) return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); $('#rdPrevChap')?.click(); }
  else if (e.key === 'ArrowRight') { e.preventDefault(); $('#rdNextChap')?.click(); }
  else if (e.key === 'b' || e.key === 'B') { e.preventDefault(); $('#rdNavToggle')?.click(); }
});
function enterEdit() {
  if (!RD_REL) return;
  $('#rdEditor').value = RD_RAW;
  $('#rdEditor').classList.remove('hidden'); $('#rdContent').classList.add('hidden');
  $('#rdEdit').classList.add('hidden'); $('#rdSave').classList.remove('hidden'); $('#rdCancel').classList.remove('hidden');
  $('#rdRewrite') && $('#rdRewrite').classList.add('hidden');
}
function exitEdit() {
  $('#rdEditor').classList.add('hidden'); $('#rdContent').classList.remove('hidden');
  $('#rdEdit').classList.toggle('hidden', !RD_REL); $('#rdSave').classList.add('hidden'); $('#rdCancel').classList.add('hidden');
  $('#rdRewrite') && $('#rdRewrite').classList.toggle('hidden', !rdIsChapter(RD_REL));
  $('#rdAdopt') && $('#rdAdopt').classList.toggle('hidden', !rdIsChapter(RD_REL));
  $('#rdDelete') && $('#rdDelete').classList.toggle('hidden', !rdIsChapter(RD_REL));
  $('#rdDelReview') && $('#rdDelReview').classList.toggle('hidden', !rdIsReview(RD_REL));
  $('#rdDelReviewAll') && $('#rdDelReviewAll').classList.toggle('hidden', !rdIsReview(RD_REL));
}
$('#rdEdit').addEventListener('click', enterEdit);
$('#rdCancel').addEventListener('click', exitEdit);
$('#rdSave').addEventListener('click', async () => {
  if (!RD_BOOK || !RD_REL) return;
  const content = $('#rdEditor').value; $('#rdSave').disabled = true;
  try {
    await api('/api/book/save-file', 'POST', { book: RD_BOOK.slug, rel: RD_REL, content });
    RD_RAW = content;
    $('#rdContent').innerHTML = /\.md$/i.test(RD_REL) ? mdToHtml(content) : chapterToHtml(content);
    exitEdit(); toast('已保存：' + RD_REL);
  } catch (e) { toast('保存失败：' + e.message); }
  finally { $('#rdSave').disabled = false; }
});
$('#rdBack').addEventListener('click', () => { showView('shelf'); refresh(); });
$('#rdToWrite').addEventListener('click', () => { if (RD_BOOK) openWrite(RD_BOOK); });
$('#rdRenumber').addEventListener('click', async () => {
  if (!RD_BOOK) return;
  if (!confirm('把全书章节统一为【全局连续编号 001…N】（每卷独立编号会被改成连续号），并重建索引。改前自动 git 存档可回退。写作中需先停止。确定？')) return;
  $('#rdRenumber').disabled = true;
  try {
    const r = await api('/api/book/renumber', 'POST', { book: RD_BOOK.slug });
    toast(`已全局重编号：${r.chapters} 章连续（存档 ${r.snapshot || '-'}）`);
    openReader(RD_BOOK);   // 刷新
  } catch (e) { toast('重编号失败：' + e.message); }
  finally { $('#rdRenumber').disabled = false; }
});
async function runCleanAiTraces(book, btn, onDone) {
  if (!book) return;
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '🧹 清理中…'; }
  try {
    const r = await api('/api/book/clean-ai-traces', 'POST', { book: book.slug });
    const st = r.stats || {};
    const parts = [];
    if (st.stars) parts.push(`* 号 ${st.stars} 处`);
    if (st.endTags) parts.push(`尾注 ${st.endTags} 处`);
    if (st.headings) parts.push(`# 标题 ${st.headings} 处`);
    if (st.dividers) parts.push(`分割线 ${st.dividers} 处`);
    if (st.fillers) parts.push(`套话前缀 ${st.fillers} 处`);
    if (st.ellipses) parts.push(`省略号 ${st.ellipses} 处`);
    if (st.dupTitles) parts.push(`重复章名 ${st.dupTitles} 处`);
    const summary = r.touched
      ? `✅ 已清除 ${r.touched}/${r.files} 章 AI 痕迹（${parts.join('、') || '标点与格式归一化'}｜存档 ${r.snapshot || '-'}）`
      : `✅ 全书 ${r.files} 章已检查，无残留 * 号或 AI 格式痕迹`;
    toast(summary);
    if (onDone) onDone(r);
  } catch (e) { toast('清理失败：' + e.message); }
  finally { if (btn) { btn.disabled = false; btn.textContent = old; } }
}
$('#btnCleanAiTraces')?.addEventListener('click', () => runCleanAiTraces(CUR, $('#btnCleanAiTraces'), () => { if (CUR) renderBoard(CUR.slug); }));
$('#rdCleanAiTraces')?.addEventListener('click', () => runCleanAiTraces(RD_BOOK, $('#rdCleanAiTraces'), (r) => { if (r.touched && RD_REL) loadReaderFile(RD_REL); }));
$('#btnReadFromWrite').addEventListener('click', () => { if (CUR) openReader(CUR); });
$('#btnRead').addEventListener('click', () => { if (CUR) openReader(CUR); });
// 打开阅读器并直接跳到某一章（rel）——共创/写作后"直接读刚写的这一章"用。
// ---------- 立项第二步：先定文风 ----------
// 【为什么放在建书里】没有范本时模型默认往书面语走（实测无范本 36.1 字/段、还整章半角逗号；
// 网文范本是 16.2）。等作者写完几章再回头挂范本就晚了——前面几章已经定了调，后面还得向它们看齐。
// 挑的是【一段真文字】而不是一个形容词标签：形容词进提示词就退化成"多用短句"这类废话，压不住任何东西。
let NB_VOICE = null;
let NB_VOICE_CANDS = [];
function nbVoiceReset() {
  NB_VOICE = null; NB_VOICE_CANDS = [];
  const box = $('#nbVoiceCands'); if (box) box.innerHTML = '';
  const tip = $('#nbVoicePick'); if (tip) tip.textContent = '';
}
function nbVoiceRender() {
  $('#nbVoiceCands').innerHTML = NB_VOICE_CANDS.map((c, i) => `
    <div class="nb-cand${NB_VOICE && NB_VOICE.name === c.name ? ' on' : ''}" data-pick="${i}">
      <div class="nb-cand-head"><b>${esc(c.name)}</b><span class="chip-tip">${esc(c.hint)}</span>
        <div class="grow"></div><span class="nb-cand-mark">${NB_VOICE && NB_VOICE.name === c.name ? '✓ 已选' : '点这里选它'}</span></div>
      <div class="nb-cand-body">${esc(c.text)}</div>
    </div>`).join('');
  $('#nbVoiceCands').querySelectorAll('[data-pick]').forEach(el => el.addEventListener('click', () => {
    const c = NB_VOICE_CANDS[+el.dataset.pick];
    NB_VOICE = (NB_VOICE && NB_VOICE.name === c.name) ? null : { name: c.name, text: c.text };
    $('#nbVoicePick').textContent = NB_VOICE ? `已选「${NB_VOICE.name}」——开写后它就是本书范本` : '还没挑（可以不挑，直接开写）';
    nbVoiceRender();
  }));
}
$('#nbVoiceGen') && $('#nbVoiceGen').addEventListener('click', async () => {
  // 书名在第二步的 #nbFinalTitle（点候选或自己写都会填到它），不是第一步的 #nbTheme 输入框
  const title = $('#nbFinalTitle').value.trim();
  if (!title) { $('#nbErr2').textContent = '先定个书名（点上面的候选，或自己写一个），AI 才知道要写什么的开头'; return; }
  const b = $('#nbVoiceGen'); const old = b.textContent;
  b.disabled = true; b.textContent = '生成中…（5 段并发，约 1 分钟）'; $('#nbErr2').textContent = '';
  try {
    const r = await api('/api/book/voice-boot', 'POST', {
      title, genre: $('#nbTheme') ? $('#nbTheme').value.trim() : '',
      synopsis: $('#nbSynopsis') ? $('#nbSynopsis').value.trim() : '',
      model: $('#nbModel').value, words: 700,
    });
    NB_VOICE_CANDS = r.candidates || [];
    nbVoiceRender();
    $('#nbVoicePick').textContent = '点一段选它；都不满意就再生成一批';
    b.textContent = '换五段再看看';
  } catch (e) { $('#nbErr2').textContent = '生成失败：' + e.message; b.textContent = old; }
  finally { b.disabled = false; }
});

// ---------- 文风范本：本书文风的唯一来源 ----------
// 程序不再内置任何"该怎么写"的规则（那等于把开发者的审美强加给每本书）。
// 风格锚定在具体文本上：范本原文 + 从范本提炼的手法卡。
let VC_CANDS = [];
async function vcRefresh() {
  const r = await api('/api/book/voice', 'POST', { book: CUR.slug });
  const refs = r.refs || [];
  $('#vcList').innerHTML = refs.length
    ? refs.map(x => `<div class="rd-dup-row" style="display:flex;align-items:center;gap:8px">
        <b style="flex:1">${esc(x.name)}</b><span class="rd-kb">${x.chars} 字</span>
        <button class="btn ghost tiny" data-del="${esc(x.file)}">移除</button></div>`).join('')
    : '<div class="rd-empty">还没有范本 —— 此时程序只给最低要求，文风由模型自由发挥。</div>';
  $('#vcList').querySelectorAll('[data-del]').forEach(b => b.addEventListener('click', async () => {
    await api('/api/book/voice-remove', 'POST', { book: CUR.slug, file: b.dataset.del });
    vcRefresh();
  }));
  $('#vcCardText').textContent = r.card || '（还没提炼手法卡）';
}
function openVoice() {
  if (!CUR) return;
  $('#vcErr').textContent = ''; $('#vcName').value = ''; $('#vcText').value = '';
  $('#vcCands').innerHTML = ''; VC_CANDS = [];
  $('#voiceModal').classList.remove('hidden');
  vcRefresh().catch(e => { $('#vcErr').textContent = e.message; });
}
$('#btnVoice') && $('#btnVoice').addEventListener('click', openVoice);
$('#vcClose') && $('#vcClose').addEventListener('click', () => $('#voiceModal').classList.add('hidden'));

$('#vcAdd') && $('#vcAdd').addEventListener('click', async () => {
  const text = $('#vcText').value.trim();
  if (!text) { $('#vcErr').textContent = '内容是空的'; return; }
  $('#vcErr').textContent = '';
  try {
    await api('/api/book/voice-add', 'POST', { book: CUR.slug, name: $('#vcName').value.trim() || '范本', text });
    $('#vcName').value = ''; $('#vcText').value = '';
    await vcRefresh(); toast('范本已挂上');
  } catch (e) { $('#vcErr').textContent = e.message; }
});

$('#vcBoot') && $('#vcBoot').addEventListener('click', async () => {
  const b = $('#vcBoot'); const old = b.textContent;
  b.disabled = true; b.textContent = '生成中…（约 1 分钟）'; $('#vcErr').textContent = '';
  try {
    const r = await api('/api/book/voice-boot', 'POST', { book: CUR.slug, words: 600 });
    VC_CANDS = r.candidates || [];
    $('#vcCands').innerHTML = VC_CANDS.map((c, i) => `
      <div style="border:1px solid var(--border,#333);border-radius:8px;padding:8px 10px;margin:8px 0">
        <div style="display:flex;align-items:center;gap:8px;margin-bottom:4px">
          <b>${esc(c.name)}</b><span class="chip-tip">${esc(c.hint)}</span>
          <div class="grow"></div>
          <button class="btn primary tiny" data-adopt="${i}">就要这个</button>
        </div>
        <div style="white-space:pre-wrap;font-size:13px;max-height:200px;overflow:auto;opacity:.9">${esc(c.text)}</div>
      </div>`).join('');
    $('#vcCands').querySelectorAll('[data-adopt]').forEach(btn => btn.addEventListener('click', async () => {
      await api('/api/book/voice-boot-adopt', 'POST', { book: CUR.slug, candidate: VC_CANDS[+btn.dataset.adopt] });
      await vcRefresh(); toast('已设为本书范本');
    }));
  } catch (e) { $('#vcErr').textContent = e.message; }
  finally { b.disabled = false; b.textContent = old; }
});

$('#vcCard') && $('#vcCard').addEventListener('click', async () => {
  const b = $('#vcCard'); const old = b.textContent;
  b.disabled = true; b.textContent = '提炼中…'; $('#vcErr').textContent = '';
  try {
    const r = await api('/api/book/voice-card', 'POST', { book: CUR.slug });
    $('#vcCardText').textContent = r.card || '';
    toast('手法卡已更新');
  } catch (e) { $('#vcErr').textContent = e.message; }
  finally { b.disabled = false; b.textContent = old; }
});

// ---------- 单章重写：换模型 / 改章名 / 重新给情节 ----------
// 放在阅读页：作者读到哪一章不满意，当场就能重写那一章，不用回写作台绕一圈。
const rdIsChapter = (rel) => /^chapters\//.test(rel || '') && /\.txt$/i.test(rel || '');
// 自检/审稿：reviews/ 下的 .md/.txt。它们不只是产物——contextpack 会把【最近一份】
// 里的未决项回喂进写作提示词，所以跑偏的那份必须能删掉，否则会一直影响后面每一批。
const rdIsReview = (rel) => /^reviews\/[^/]+\.(md|txt)$/i.test(rel || '');

let CRAFT_OPTS = null;
async function loadCraftOpts() {
  if (CRAFT_OPTS) return CRAFT_OPTS;
  try { CRAFT_OPTS = await api('/api/craft-options', 'POST', {}); } catch { CRAFT_OPTS = { slants: [], romance: [] }; }
  return CRAFT_OPTS;
}
function crRenderOptions(o) {
  $('#crSlants').innerHTML = (o.slants || []).map(sl =>
    `<label class="chip" title="${esc(sl.tip || '')}"><input type="checkbox" value="${esc(sl.id)}">`
    + `<span>${esc(sl.name)}</span><span class="chip-tip">${esc(sl.tip || '')}</span></label>`).join('');
  // 点了就高亮，一眼看得出选了几项
  $('#crSlants').querySelectorAll('.chip input').forEach(cb => {
    cb.addEventListener('change', () => cb.closest('.chip').classList.toggle('on', cb.checked));
  });
  $('#crRomance').innerHTML = '<option value="">（用本书基线档）</option>'
    + (o.romance || []).map(r => `<option value="${esc(r.id)}">${esc(r.name)} — ${esc(r.short)}</option>`).join('');
}
const crPickedSlants = () =>
  [...$('#crSlants').querySelectorAll('.chip input:checked')].map(cb => cb.value).join(',');

function crSyncTip() {
  const id = $('#crModel').value;
  const m = (STATE.models || []).find(x => x.id === id);
  const tip = $('#crModelTip');
  if (!tip) return;
  tip.textContent = id === 'api-local'
    ? '本地模型免费但慢（单章约 3–6 分钟），文笔弱于云端强模型——这一章要质量的话建议选 codex / claude。'
    : (m && m.kind === 'api') ? '直连接口，无窗口，约 1–3 分钟。'
    : 'CLI 无头调用，约 1–8 分钟。';
}

function openChapterRewrite() {
  if (!RD_BOOK || !rdIsChapter(RD_REL)) return;
  const base = RD_REL.split('/').pop().replace(/\.txt$/i, '');
  const num = (base.match(/^(\d{1,4})/) || [])[1] || '?';
  const title = base.replace(/^\d{1,4}/, '');
  $('#crWhich').innerHTML = `正在重写：<b>第 ${num} 章《${esc(title)}》</b>`;
  // 模型下拉：CLI + API（含本地）都能重写——重写本质就是"喂 prompt 拿正文"
  const avail = (STATE.models || []).filter(m => (CW_MODELS.includes(m.id) || m.kind === 'api') && m.available);
  const prefer = CW_MODELS.find(id => avail.some(m => m.id === id)) || (avail[0] || {}).id;
  $('#crModel').innerHTML = avail.map(m => `<option value="${m.id}" ${m.id === prefer ? 'selected' : ''}>${esc(m.name)}</option>`).join('');
  $('#crModel').onchange = crSyncTip; crSyncTip();
  $('#crTitle').value = ''; $('#crPlot').value = ''; $('#crNote').value = '';
  $('#crTitleMode').value = 'keep'; $('#crTitleWrap').classList.add('hidden');
  $('#crPolish').checked = false; $('#crPolish').closest('.chip').classList.remove('on');
  $('#crCriticWrap').classList.add('hidden');
  // 挑刺模型下拉：跟主模型同一批候选，默认留空=用同一个模型（但会提示换一个更好）
  const cav = (STATE.models || []).filter(m => (CW_MODELS.includes(m.id) || m.kind === 'api') && m.available);
  $('#crCritic').innerHTML = '<option value="">（用同一个模型，效果打折）</option>'
    + cav.map(m => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
  loadCraftOpts().then(crRenderOptions);
  $('#crErr').textContent = ''; $('#crStatus').textContent = '';
  $('#crGo').disabled = false;
  $('#chRewriteModal').classList.remove('hidden');
  // 已有重写在后台跑 → 直接进等待态并接上轮询，别让用户重复提交
  api('/api/book/rewrite-chapter-status', 'POST', { book: RD_BOOK.slug }).then((s) => {
    if (s && s.status === 'running') {
      $('#crGo').disabled = true;
      $('#crStatus').textContent = '⏳ ' + (s.msg || '上一次的重写还在跑…');
      crStartPoll(RD_BOOK);
    }
  }).catch(() => {});
}
// 删除本章。逐章把关的工作流里，不满意就删掉重来比在旧文上重写干净——
// 重写会被原文的结构锚住，删掉重生成才是真的从头再来。
$('#rdDelete') && $('#rdDelete').addEventListener('click', async () => {
  if (!RD_BOOK || !rdIsChapter(RD_REL)) return;
  const base = RD_REL.split('/').pop().replace(/\.txt$/i, '');
  if (!confirm(`删除《${base}》？

会先 git 存档，并把原文备份到书目录的 .deleted/，两样都能取回。`)) return;
  try {
    const r = await api('/api/book/delete-chapters', 'POST', { book: RD_BOOK.slug, rels: [RD_REL] });
    toast(`已删 ${r.count} 章` + (r.snapshot ? `（存档 ${r.snapshot}）` : ''));
    await openReader(RD_BOOK);          // 目录要刷新，被删的那章不该还在左侧列着
  } catch (e) { toast(e.message); }
});
// 删这一份自检 / 清空全部自检
async function rdDeleteReviews(all) {
  if (!RD_BOOK) return;
  if (!all && !rdIsReview(RD_REL)) return;
  const tip = all
    ? '清空这本书 reviews/ 下的【全部】自检与审稿？'
    : `删除《${(RD_REL || '').split('/').pop()}》？`;
  if (!confirm(tip + '\n\n都会备份到书目录的 .deleted/，可以取回。')) return;
  try {
    const r = await api('/api/book/delete-reviews', 'POST',
      all ? { book: RD_BOOK.slug, all: true } : { book: RD_BOOK.slug, rels: [RD_REL] });
    toast(`已删 ${r.count} 份自检`);
    await openReader(RD_BOOK);        // 左侧目录要刷新
  } catch (e) { toast(e.message); }
}
$('#rdDelReview') && $('#rdDelReview').addEventListener('click', () => rdDeleteReviews(false));
$('#rdDelReviewAll') && $('#rdDelReviewAll').addEventListener('click', () => rdDeleteReviews(true));
$('#rdRewrite') && $('#rdRewrite').addEventListener('click', openChapterRewrite);
// 这一章写得对味 → 设为范本。长期看这是最有价值的一条路：书越写越像它自己。
$('#rdAdopt') && $('#rdAdopt').addEventListener('click', async () => {
  if (!RD_BOOK || !rdIsChapter(RD_REL)) return;
  try {
    await api('/api/book/voice-adopt-chapter', 'POST', { book: RD_BOOK.slug, rel: RD_REL });
    toast('已设为本书文风范本——后续章节会向它看齐');
  } catch (e) { toast(e.message); }
});
// 只有「我自己指定」才需要输入框，其余两种模式藏起来，别让人以为必须填
$('#crTitleMode') && $('#crTitleMode').addEventListener('change', () => {
  $('#crTitleWrap').classList.toggle('hidden', $('#crTitleMode').value !== 'manual');
});
$('#crPolish') && $('#crPolish').addEventListener('change', () => {
  const on = $('#crPolish').checked;
  $('#crPolish').closest('.chip').classList.toggle('on', on);
  $('#crCriticWrap').classList.toggle('hidden', !on);
});
// 关弹窗【只关界面，不停任务】——后台照写。轮询留着，写完照样 toast 并刷新目录。
$('#crClose') && $('#crClose').addEventListener('click', () => $('#chRewriteModal')?.classList.add('hidden'));
$('#crCancel') && $('#crCancel').addEventListener('click', () => $('#chRewriteModal')?.classList.add('hidden'));
// 重写在【后台】跑：起任务后立刻返回，前端轮询。关掉弹窗、切去别的页面都不会打断它——
// 之前做成同步请求，中途任何一环断掉（webview 超时/关弹窗/应用重启）整个活就白干且不留痕迹。
let crPoll = null;
function crStopPoll() { if (crPoll) { clearInterval(crPoll); crPoll = null; } }
function crStartPoll(book) {
  crStopPoll();
  crPoll = setInterval(async () => {
    let s;
    try { s = await api('/api/book/rewrite-chapter-status', 'POST', { book: book.slug }); }
    catch { return; }                       // 网络抖一下不算失败，下一拍再看
    if (s.status === 'running') {
      const st = $('#crStatus'); if (st) st.textContent = '⏳ ' + (s.msg || '重写中…');
      if (TASK.kind === 'rewrite-chapter') taskProgress({ text: s.msg || '重写中…' });
      return;
    }
    crStopPoll();
    taskEnd('rewrite-chapter');
    const goBtn = $('#crGo'); if (goBtn) goBtn.disabled = false;
    if (s.status === 'done') {
      const msg = `第 ${s.num} 章已重写（${s.before} → ${s.words} 字）`
        + (s.title && s.oldTitle && s.title !== s.oldTitle ? `，章名 → 《${s.title}》` : '');
      const st = $('#crStatus'); if (st) st.textContent = '';
      toast(msg);
      try { await openReaderAt(book, s.rel); } catch {}   // 章名可能变了→刷新目录并停在新文件上
      // 跑完不关窗：结论留在结果区（阅读台已在弹窗后面跳到这一章，关掉就能看）。
      // 没有结果区（老结构）才退回原来的"关窗"行为。
      if (!showModalResultText('cr', '✅ ' + msg + '\n阅读台已跳到这一章，关掉这个弹窗就能看；不满意可以改改参数再跑一次。')) {
        $('#chRewriteModal')?.classList.add('hidden');
      }
    } else if (s.status === 'error') {
      const st = $('#crStatus'); if (st) st.textContent = '';
      $('#crErr').textContent = s.error || '重写失败';
      showModalResultText('cr', '⛔ 重写失败：' + (s.error || '未知'));
    }
  }, 3000);
}

$('#crGo') && $('#crGo').addEventListener('click', async () => {
  if (!RD_BOOK || !RD_REL) return;
  const book = RD_BOOK, model = $('#crModel').value;
  $('#crGo').disabled = true; $('#crErr').textContent = '';
  clearModalResult('cr');   // 再跑一次 → 先清掉上一轮的结论
  const pol = $('#crPolish').checked;
  $('#crStatus').textContent = '⏳ 正在重写…'
    + (model === 'api-local' ? '（本地模型约 3–6 分钟）' : '（约 1–8 分钟）')
    + (pol ? '＋打磨两轮，总时长约翻倍。' : '')
    + ' 在后台跑，关掉这个弹窗也不会中断。';
  try {
    await api('/api/book/rewrite-chapter', 'POST', {
      book: book.slug, rel: RD_REL, model,
      titleMode: $('#crTitleMode').value, newTitle: $('#crTitle').value.trim(),
      plot: $('#crPlot').value.trim(), note: $('#crNote').value.trim(),
      slant: crPickedSlants(), romance: $('#crRomance').value || null,
      polish: $('#crPolish').checked, critic: $('#crCritic').value || '',
    });
    // 重写单章在后台跑（关弹窗也不断）→ 登进任务条，作者切去别处也看得见它还在跑。
    // 后端没有"停单章重写"的接口，onStop 留空 → 任务条上的停止自动置灰。
    taskStart({ kind: 'rewrite-chapter', label: '重写本章' + (book.title ? ' ·《' + book.title + '》' : ''), text: '已起任务，后台跑' });
    crStartPoll(book);                       // 起好了就开始轮询，不再占着这个请求
  } catch (e) {
    taskEnd('rewrite-chapter');
    $('#crStatus').textContent = '';
    $('#crErr').textContent = e.message;
    $('#crGo').disabled = false;
    showModalResultText('cr', '⛔ 起任务失败：' + e.message);
  }
});

async function openReaderAt(book, rel) {
  await openReader(book, { autoLoad: !rel });
  if (rel) { try { await loadReaderFile(rel); } catch {} }
}

// ---------- 删除书 ----------
let DEL_BOOK = null;
function openDelete(b) {
  DEL_BOOK = b;
  $('#dlName').textContent = '《' + b.title + '》　' + (b.stats?.chapters || 0) + ' 章 · ' + (b.stats?.kb || 0) + 'KB';
  $('#dlFiles').checked = false; $('#dlErr').textContent = '';
  $('#delModal').classList.remove('hidden');
}
$('#dlClose').addEventListener('click', () => $('#delModal').classList.add('hidden'));
$('#dlCancel').addEventListener('click', () => $('#delModal').classList.add('hidden'));
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] $('#delModal').addEventListener('click', (e) => { if (e.target === $('#delModal')) $('#delModal').classList.add('hidden'); });
$('#dlConfirm').addEventListener('click', async () => {
  if (!DEL_BOOK) return;
  $('#dlConfirm').disabled = true; $('#dlErr').textContent = '删除中…';
  try {
    const r = await api('/api/book/delete', 'POST', { book: DEL_BOOK.slug, deleteFiles: $('#dlFiles').checked });
    $('#delModal').classList.add('hidden');
    if (CUR && CUR.slug === DEL_BOOK.slug) showView('shelf');
    await refresh();
    toast('已删除《' + r.title + '》' + (r.filesDeleted ? '（含磁盘文件）' : '（保留磁盘文件）'));
  } catch (e) { $('#dlErr').textContent = '失败：' + e.message; }
  finally { $('#dlConfirm').disabled = false; }
});

// ---------- 新建书 · AI 立项 ----------
let NB_TITLES = [], NB_SEL = -1;
let NB_REF_STYLE = null;   // 对标分析出的 {name,rules}；有则立项前设为本书文风
let NB_PLAN_MODE = 'compass';
let NB_ROMANCE = 'warm';   // 感情线档位：none|light|warm|bold（建书表单，默认推荐档）   // compass=全书粗罗盘(默认) | freehand=探索式·只给手法(全书无大纲，情节作者逐段给)
// 开局架构切换：探索式时罗盘卷数无意义 → 置灰
(function initNbPlanSeg() {
  const rseg0 = document.getElementById('nbRomance');
  if (rseg0) rseg0.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn'); if (!btn) return;
    NB_ROMANCE = btn.dataset.rom || 'warm';
    rseg0.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('on', b === btn));
    const h = document.getElementById('nbRomanceHint');
    const TXT = {
      none: '🚫 不写感情线：异性角色按功能人物写（对手、伙伴、客户），不给暧昧笔墨。适合纯权谋/悬疑/事业流。',
      light: '🌤 淡：有感情线但克制，几十章推进一小步，靠一两个细节维持，不设三角、不做感情高潮。',
      warm: '💗 暧昧（推荐）：走留白路线——写距离不写身体、未完成的动作、让旁人点破、用物件承载。每 3–5 章一个暧昧节拍。',
      bold: '🔥 浓：感情戏是主线之一，可写亲密但止于门口（场景转换带过），仅限成年角色，不写露骨过程。',
    };
    const RED = ' 红线（任何档位都不放宽）：未成年角色只到少年心动，不写身体；不写露骨性描写。越线整本书会被下架。';
    if (h) h.innerHTML = (TXT[NB_ROMANCE] || '') + '<b>' + RED + '</b>';
  });
  const seg = document.getElementById('nbPlanMode'); if (!seg) return;
  seg.addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn'); if (!btn) return;
    NB_PLAN_MODE = btn.dataset.plan === 'freehand' ? 'freehand' : 'compass';
    seg.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('on', b === btn));
    const vc = document.getElementById('nbVolCount');
    if (vc) { vc.disabled = NB_PLAN_MODE === 'freehand'; vc.style.opacity = NB_PLAN_MODE === 'freehand' ? '.4' : ''; }
    const hint = document.getElementById('nbPlanHint');
    if (hint) hint.textContent = NB_PLAN_MODE === 'freehand'
      ? '🌱 探索式：圣经只写【写作手法 + 主角名 + 故事概述】——不出全书概略大纲、不出罗盘、每一卷也不建大纲。之后在「🤝 我来主笔」里，你一段段给故事情节，AI 据每段自拆 3–5 章连写；配角写到谁才临时起名并登记名册。'
      : '推荐「粗罗盘」：AI 只给每卷一行走向当指南针，不铺细节，之后逐卷共创。选「探索式」则圣经只写手法+主角名+故事概述，全书不出任何大纲，剧情你一段段给。';
  });
})();
// 目标字数：框里只填数字，单位固定"万字" → 拼成 "200万字"
// 填短篇/中短篇字数（≤30万字）时，若用户还没手改过规划卷数，自动联动缩减 #nbVolCount（防 5 万字短篇顶着 30 卷立项成"一卷一章"）
function getWords() {
  const v = ($('#nbWords').value || '').replace(/[^0-9.]/g, '');
  return v ? v + '万字' : '';
}
$('#nbVolCount')?.addEventListener('input', () => { $('#nbVolCount').dataset.userTouched = '1'; });
$('#nbWords')?.addEventListener('input', () => {
  const vc = $('#nbVolCount');
  if (!vc || vc.dataset.userTouched === '1') return;
  const wan = parseFloat(($('#nbWords').value || '').replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(wan) || wan <= 0) { vc.value = '30'; return; }
  vc.value = String(wan <= 2 ? 1 : wan <= 5.5 ? 2 : wan <= 9 ? 4 : wan <= 15 ? 6 : wan <= 30 ? 10 : 30);
});
function openModal() {
  $('#modal').classList.remove('hidden');
  $('#nbStep1').classList.remove('hidden'); $('#nbStep2').classList.add('hidden');
  $('#nbAdv').classList.add('hidden'); if ($('#nbImport')) $('#nbImport').classList.add('hidden');
  $('#nbErr').textContent = ''; $('#nbFinalTitle').value = ''; $('#nbLaunch').disabled = true;
  // 重置对标状态
  NB_REF_STYLE = null;
  nbVoiceReset();   // 换一本书就换一套文风候选，别把上一本挑的带过来
  // 重置开局架构为默认「粗罗盘」
  NB_PLAN_MODE = 'compass';
  const pseg = document.getElementById('nbPlanMode');
  if (pseg) pseg.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('on', b.dataset.plan === 'compass'));
  const rseg = $('#nbRomance');
  if (rseg) rseg.querySelectorAll('.seg-btn').forEach(b => b.classList.toggle('on', b.dataset.rom === 'warm'));
  NB_ROMANCE = 'warm';
  const pvc = document.getElementById('nbVolCount'); if (pvc) { pvc.disabled = false; pvc.style.opacity = ''; delete pvc.dataset.userTouched; }
  if ($('#nbRefPanel')) $('#nbRefPanel').classList.add('hidden');
  if ($('#nbrsUrl')) $('#nbrsUrl').value = '';
  if ($('#nbrsSample')) $('#nbrsSample').value = '';
  if ($('#nbrsMulti')) $('#nbrsMulti').checked = false;
  if ($('#nbrsStatus')) $('#nbrsStatus').textContent = '';
  $('#nbTheme').focus();
}
function closeModal() { $('#modal').classList.add('hidden'); }
$('#btnNewBook').addEventListener('click', openModal);
$('#btnImport').addEventListener('click', () => { openModal(); $('#nbImport').classList.remove('hidden'); $('#nbImport').scrollIntoView({ block: 'nearest' }); setTimeout(() => $('#nbImpDir').focus(), 50); });
$('#nbCancel').addEventListener('click', closeModal);
$('#modalClose').addEventListener('click', closeModal);
// 点遮罩空白处关闭（点卡片内部不关）
// [已禁用点背景关闭：功能弹窗只能点关闭/取消按钮结束，避免误触丢失操作] 新建书弹窗同理，不再点背景关闭。
// Esc 关闭
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!$('#modal').classList.contains('hidden')) closeModal();
  if (!$('#reviewModal').classList.contains('hidden')) $('#reviewModal').classList.add('hidden');
  if (!$('#styleModal').classList.contains('hidden')) $('#styleModal').classList.add('hidden');
  if (!$('#refStyleModal').classList.contains('hidden')) $('#refStyleModal').classList.add('hidden');
  if ($('#studioModal') && !$('#studioModal').classList.contains('hidden')) $('#studioModal').classList.add('hidden');
  if ($('#volPlanModal') && !$('#volPlanModal').classList.contains('hidden')) $('#volPlanModal').classList.add('hidden');
  if (!$('#delModal').classList.contains('hidden')) $('#delModal').classList.add('hidden');
  if (!$('#coverModal').classList.contains('hidden')) $('#coverModal').classList.add('hidden');
});
$('#nbAdvToggle').addEventListener('click', () => $('#nbAdv').classList.toggle('hidden'));
$('#nbImportToggle').addEventListener('click', () => $('#nbImport').classList.toggle('hidden'));
// 对标别人的书（立项前定文风，可多本）
$('#nbRefToggle') && $('#nbRefToggle').addEventListener('click', () => {
  const panel = $('#nbRefPanel'); panel.classList.toggle('hidden');
  if (!panel.classList.contains('hidden') && $('#nbrsProfile') && $('#nbrsProfile').options.length <= 1) {
    api('/api/unzoo/profiles', 'POST', {}).then(r => {
      $('#nbrsProfile').innerHTML = '<option value="">（选 Unzoo 账号）</option>' +
        (r.profiles || []).map(p => `<option value="${p.path}">${p.name}</option>`).join('');
    }).catch(() => { $('#nbrsProfile').innerHTML = '<option value="">（未连上 Unzoo）</option>'; });
  }
});
$('#nbrsAnalyze') && $('#nbrsAnalyze').addEventListener('click', async () => {
  const urls = $('#nbrsUrl').value.split('\n').map(s => s.trim()).filter(Boolean);
  const multi = $('#nbrsMulti').checked;
  const sample = $('#nbrsSample').value.trim();
  const fanqie = multi || urls.length > 0;
  let body;
  if (fanqie) { body = { bookUrls: urls, multi: !!multi, profilePath: $('#nbrsProfile').value, model: $('#nbModel').value }; }
  else if (sample.length >= 40) { body = { sample, model: $('#nbModel').value }; }
  else { $('#nbrsStatus').textContent = '填番茄链接(可多本)/勾"读已打开的页"，或贴几百字对标正文'; return; }
  $('#nbrsAnalyze').disabled = true;
  $('#nbrsStatus').textContent = fanqie ? 'Unzoo 打开番茄→截图→claude 视觉分析中…（多本更久，约 1–4 分钟）' : 'AI 分析文风中…（约 1–3 分钟）';
  try {
    const r = await api('/api/book/analyze-style', 'POST', body);
    NB_REF_STYLE = { name: r.name || '对标文风', rules: r.rules || '' };
    $('#nbrsStatus').innerHTML = '✅ 已采用对标文风：<b>' + NB_REF_STYLE.name + '</b>（立项将全程照这个腔写；重新分析可覆盖）';
  } catch (e) { NB_REF_STYLE = null; $('#nbrsStatus').textContent = '分析失败：' + e.message; }
  finally { $('#nbrsAnalyze').disabled = false; }
});
// 原生选择文件夹（仅 Tauri 桌面端有；浏览器里提示手动粘贴）
$('#nbImpBrowse').addEventListener('click', async () => {
  const inv = window.__TAURI__ && window.__TAURI__.core && window.__TAURI__.core.invoke;
  if (!inv) { toast('请在桌面应用里使用"选择"，或直接粘贴完整路径'); $('#nbImpDir').focus(); return; }
  try {
    const dir = await inv('pick_folder');
    if (dir) {
      $('#nbImpDir').value = dir;
      try { const r = await api('/api/detect-title', 'POST', { dir }); if (r.title && !$('#nbImpTitle').value.trim()) $('#nbImpTitle').value = r.title; } catch {}
    }
  }
  catch (e) { toast('打开文件夹选择失败：' + e.message); }
});
$('#nbSelfNameLink').addEventListener('click', nbSelfName);

// 导入已有文件夹 → 继续写
$('#nbImpBtn').addEventListener('click', async () => {
  const dir = $('#nbImpDir').value.trim();
  if (!dir) { $('#nbImpErr').textContent = '请填文件夹路径'; return; }
  $('#nbImpBtn').disabled = true; $('#nbImpErr').textContent = '导入中…';
  try {
    const r = await api('/api/book/import', 'POST', { dir, title: $('#nbImpTitle').value.trim(), model: $('#nbImpModel').value });
    // 确认门：导入只注册 + 代码归档文件，【不自动开写】。打开写作台让你检查后再点"开始写作"。
    $('#modal').classList.add('hidden');
    await refresh();
    const book = STATE.books.find(b => b.slug === r.book.slug) || r.book;
    openWrite(book);
    toast('已导入《' + book.title + '》(' + (r.book.stats?.chapters || 0) + '章) 并归档到 chapters/，请检查后点【开始写作】续写');
  } catch (e) { $('#nbImpErr').textContent = '失败：' + e.message; $('#nbImpBtn').disabled = false; }
});

// 步骤1 → 生成候选书名 → 步骤2
$('#nbPropose').addEventListener('click', proposeTitles);
$('#nbRegen').addEventListener('click', proposeTitles);
$('#nbBack2').addEventListener('click', () => { $('#nbStep2').classList.add('hidden'); $('#nbStep1').classList.remove('hidden'); });
async function proposeTitles() {
  const theme = $('#nbTheme').value.trim();
  if (!theme) { $('#nbErr').textContent = '请先写题材/想法'; return; }
  $('#nbStep1').classList.add('hidden'); $('#nbStep2').classList.remove('hidden');
  $('#nbErr2').textContent = ''; $('#nbTitles').innerHTML = ''; $('#nbLoading').classList.remove('hidden');
  NB_SEL = -1;
  try {
    const r = await api('/api/book/propose-titles', 'POST', { theme, words: getWords(), model: $('#nbModel').value });
    NB_TITLES = r.titles || [];
    $('#nbLoading').classList.add('hidden');
    renderTitleCards();
  } catch (e) {
    $('#nbLoading').classList.add('hidden');
    $('#nbErr2').textContent = '生成失败：' + e.message + '\n（可换个模型，或直接在上面自己写书名）';
  }
}
function renderTitleCards() {
  const box = $('#nbTitles'); box.innerHTML = '';
  NB_TITLES.forEach((t, i) => {
    const c = el('div', 'nb-title-card', `<div class="t">《${esc(t.title)}》</div><div class="p">${esc(t.premise || '')}</div>`);
    c.addEventListener('click', () => { NB_SEL = i; renderTitleCards(); $('#nbFinalTitle').value = t.title; nbTitleSync(); });
    if (i === NB_SEL) c.classList.add('sel');
    box.appendChild(c);
  });
}
function nbTitleSync() { $('#nbLaunch').disabled = !$('#nbFinalTitle').value.trim(); }
// 自己起名直接立项（跳过 AI 建议）
function nbSelfName() {
  const theme = $('#nbTheme').value.trim();
  if (!theme) { $('#nbErr').textContent = '请先写题材/想法'; return; }
  $('#nbStep1').classList.add('hidden'); $('#nbStep2').classList.remove('hidden');
  $('#nbErr2').textContent = ''; $('#nbTitles').innerHTML = ''; $('#nbLoading').classList.add('hidden');
  NB_TITLES = []; NB_SEL = -1; nbTitleSync(); $('#nbFinalTitle').focus();
}

// 步骤2 → 确认并开写（建书 + 全卷立项 + 开写）
$('#nbFinalTitle').addEventListener('input', nbTitleSync);
$('#nbLaunch').addEventListener('click', async () => {
  const title = $('#nbFinalTitle').value.trim();
  if (!title) { $('#nbErr2').textContent = '请填一个书名（点候选或自己写）'; return; }
  $('#nbLaunch').disabled = true; $('#nbErr2').textContent = '正在建书并启动 AI 立项…';
  try {
    const r = await api('/api/book/launch', 'POST', {
      title, theme: $('#nbTheme').value.trim(),
      words: getWords(), model: $('#nbModel').value,
      style: NB_REF_STYLE || $('#nbStyle').value,   // 对标分析过 → 用对标文风；否则用下拉预设
      participation: $('#nbWriteMode').value,   // auto | volume | chapter
      volumes: $('#nbVolCount') ? $('#nbVolCount').value : '',   // 罗盘卷数（只出粗走向）
      characters: $('#nbChars') ? $('#nbChars').value.trim() : '',   // 作者指定的角色（AI 原样采用）
      planMode: NB_PLAN_MODE,   // freehand=探索式：只给写作手法，全书不出任何大纲，情节作者逐段给
      romance: NB_ROMANCE,      // 感情线档位：写进该书写作规范，全程约束分寸（含未成年红线）
      voiceRef: NB_VOICE,       // 挑中的那段开头 → 本书第一份范本 + 手法卡（没挑就是 null）
    });
    $('#modal').classList.add('hidden');
    await refresh();
    const book = STATE.books.find(b => b.slug === r.book.slug) || r.book;
    openWrite(book); setWriting(true); openStream(book.slug);
    const st = r.book && r.book.style;
    const free = NB_PLAN_MODE === 'freehand';
    toast('已立项《' + title + '》' + (NB_VOICE ? ' · 文风范本：' + NB_VOICE.name : (st ? ' · 文风：' + st.name : '')) + '，AI 正在' +
      (free ? '定写作手法（只写手法+主角名+故事概述，不出任何大纲）。手法出来后，在「🤝 我来主笔」里给第一段故事情节，AI 自拆 3–5 章。'
            : '搭设定 + 全书罗盘（每卷一句话走向）。罗盘出来后，用「🧭 本卷大纲」逐卷共创再写。'));
  } catch (e) { $('#nbErr2').textContent = '失败：' + e.message; $('#nbLaunch').disabled = false; }
});

// 高级：仅手动创建
$('#nbManualCreate').addEventListener('click', async () => {
  const title = $('#nbTitle').value.trim();
  if (!title) { $('#nbErr').textContent = '手动模式下书名不能为空'; return; }
  try {
    await api('/api/book/create', 'POST', {
      title, genre: $('#nbGenre').value.trim(), model: $('#nbModel').value,
      totalWords: getWords(), volumes: $('#nbVolumes').value.trim(),
      chaptersPerVolume: $('#nbCpv').value.trim(), batchSize: Number($('#nbBatch').value) || 3,
    });
    $('#modal').classList.add('hidden');
    ['nbTitle', 'nbGenre', 'nbWords', 'nbVolumes', 'nbCpv', 'nbBatch', 'nbTheme'].forEach(id => { const e = $('#' + id); if (e) e.value = ''; });
    await refresh(); toast('已创建《' + title + '》');
  } catch (e) { $('#nbErr').textContent = e.message; }
});

// ---------- 用量 ----------
async function renderUsage() {
  const u = await api('/api/usage').catch(() => ({ books: {} }));
  const list = $('#usageList'); list.innerHTML = '';
  const entries = Object.entries(u.books || {});
  if (!entries.length) { list.innerHTML = '<div class="env-row"><span class="v">暂无用量记录。开始写作后自动统计。</span></div>'; return; }
  const apiTok = (b) => b.api ? (b.api.promptTokens || 0) + (b.api.completionTokens || 0) : 0;
  const score = (b) => (b.total || 0) + apiTok(b);
  const max = Math.max(...entries.map(([, b]) => score(b)), 1);
  // 顶部汇总：API 写作总成本（估算）—— 只要有任何一本用过 API 就显示
  const totalCost = entries.reduce((s, [, b]) => s + (b.api?.cost || 0), 0);
  const totalApiTok = entries.reduce((s, [, b]) => s + apiTok(b), 0);
  if (entries.some(([, b]) => b.api)) {
    const head = el('div', 'usage-row');
    head.innerHTML = `<div class="top"><span class="title">💰 API 写作总成本（估算）</span><span class="num">${fmtCost(totalCost)}</span></div>
      <div style="margin-top:5px;color:var(--muted);font-size:11.5px">共 ${fmtTok(totalApiTok)} tokens · 仅直连大模型接口（智谱/DeepSeek/通义）按量计费；免费模型（glm 系列 *flash）成本为 ¥0。codex/claude 走订阅、不计入金额。价格为估算，可在 config 覆盖。</div>`;
    list.appendChild(head);
  }
  for (const [slug, b] of entries.sort((a, c) => score(c[1]) - score(a[1]))) {
    const title = (STATE.books.find(x => x.slug === slug) || {}).title || slug;
    const row = el('div', 'usage-row');
    const apiLine = b.api
      ? `<div style="margin-top:4px;color:var(--muted);font-size:11.5px">🔌 API：${fmtTok(apiTok(b))} tokens · ${b.api.calls || 0} 次调用 · 估算 <b>${fmtCost(b.api.cost || 0)}</b></div>`
      : '';
    row.innerHTML = `<div class="top"><span class="title">《${esc(title)}》</span><span class="num">${fmtTok(b.total)} tokens</span></div>
      <div class="bar"><i style="width:${(score(b) / max * 100).toFixed(1)}%"></i></div>
      <div style="margin-top:7px;color:var(--muted);font-size:11.5px">${(b.total || 0).toLocaleString()} tokens（codex/claude 订阅）· 写作会话 ${Object.keys(b.sessions || {}).length}</div>${apiLine}`;
    list.appendChild(row);
  }
}

// ---------- 设置 ----------
async function renderSettings() {
  const c = STATE.config;
  const box = $('#settings');
  box.innerHTML = `
    <label class="field"><span>书库目录（写好的书都放这里）</span>
      <div class="ws-row">
        <input id="setWs" value="${esc(c.workspace || '')}" placeholder="点右侧“选择文件夹”挑一个目录">
        <button class="btn" id="setWsPick" type="button">📁 选择文件夹</button>
        <button class="btn ghost" id="setWsOpen" type="button">📂 打开</button>
      </div>
    </label>
    <label class="field"><span>默认模型</span><select id="setModel">${STATE.models.map(m => `<option value="${m.id}" ${m.id === c.defaultModel ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
    <fieldset class="field" style="border:1px solid var(--border,#333);border-radius:8px;padding:10px 12px">
      <legend style="padding:0 6px;font-size:13px;opacity:.8">🔌 API 模型（直连大模型接口写作 · 稳、能连续跑）</legend>
      <div class="modal-hint" style="margin:0 0 8px">填了 Key 就能在写作台选对应「XX API」模型。<b>智谱 glm-4-flash 免费</b>（推荐给国内/省钱）。留空=不用。已设置的显示占位、留空不覆盖。</div>
      <label class="field"><span>智谱 GLM Key（open.bigmodel.cn，形如 id.secret）</span>
        <input id="setZhipuKey" type="password" autocomplete="off" placeholder="${c.api?.zhipu?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <label class="field"><span>智谱模型</span>
        <input id="setZhipuModel" value="${esc(c.api?.zhipu?.model || 'glm-4-flash')}" placeholder="glm-4-flash / glm-4.5-flash（免费）"></label>
      <label class="field"><span>DeepSeek Key（platform.deepseek.com）</span>
        <input id="setDsKey" type="password" autocomplete="off" placeholder="${c.api?.deepseek?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <label class="field"><span>通义 DashScope Key（dashscope.console.aliyun.com，有免费额度）</span>
        <input id="setDashKey" type="password" autocomplete="off" placeholder="${c.api?.dashscope?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <label class="field"><span>百炼订阅 Key（<b>sk-sp-</b> 开头 · Token Plan / Coding Plan · 订阅制不按 token 计费）</span>
        <input id="setBlKey" type="password" autocomplete="off" placeholder="${c.api?.bailian?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <label class="field"><span>百炼订阅用哪个模型（<code>novel models --list bailian</code> 可查全部）</span>
        <input id="setBlModel" value="${esc(c.api?.bailian?.model || 'deepseek-v4-pro')}" placeholder="deepseek-v4-pro / qwen3.8-max / glm-5.2"></label>
      <div class="modal-hint" style="margin:-4px 0 8px">⚠️ 这条与按量付费的通义 API <b>完全隔离</b>，端点和模型名都不同，两个 key 不能互填。实测写网文 <code>deepseek-v4-pro</code> 文笔最好。</div>
      <label class="field"><span>豆包 / 火山方舟 Key（console.volcengine.com/ark）</span>
        <input id="setArkKey" type="password" autocomplete="off" placeholder="${c.api?.doubao?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <label class="field"><span>豆包<b>接入点 ID</b>（⚠️ 填 ep-xxxx，不是模型名；在方舟「在线推理」里建）</span>
        <input id="setArkEp" value="${esc(c.api?.doubao?.model || '')}" placeholder="ep-20260101xxxxxx"></label>
      <label class="field"><span>Kimi Key（platform.moonshot.cn）</span>
        <input id="setKimiKey" type="password" autocomplete="off" placeholder="${c.api?.moonshot?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <label class="field"><span>文心 / 千帆 Key（console.bce.baidu.com/qianfan）</span>
        <input id="setErnieKey" type="password" autocomplete="off" placeholder="${c.api?.ernie?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
    </fieldset>
    <fieldset class="field" style="border:1px solid var(--border,#333);border-radius:8px;padding:10px 12px">
      <legend style="padding:0 6px;font-size:13px;opacity:.8">🖥️ 本地模型（跑在本机 · 免费 · 离线 · 稿子不出本机）</legend>
      <div class="modal-hint" style="margin:0 0 8px">
        先装 <b>Ollama</b> 并 <code>ollama pull qwen3:14b</code>，然后在写作台选「本地模型（Ollama·免费·离线）」。
        中文网文<b>选 Qwen 系不要 Gemma</b>——Gemma 中文有翻译腔，而且不能出图。
      </div>
      <label class="field"><span>服务地址（Ollama 默认 11434；LM Studio 用 :1234/v1）</span>
        <input id="setLocalUrl" value="${esc(c.api?.local?.baseUrl || 'http://127.0.0.1:11434/v1')}" placeholder="http://127.0.0.1:11434/v1"></label>
      <label class="field"><span>模型名</span>
        <input id="setLocalModel" value="${esc(c.api?.local?.model || 'qwen3:14b')}" placeholder="qwen3:14b"></label>
      <label class="field"><span>上下文长度 num_ctx（本项目喂料 8–15K token，太小会被<b>静默截断</b>→跑题复读）</span>
        <input id="setLocalCtx" type="number" value="${c.api?.local?.numCtx ?? 16384}"></label>
      <div class="btn-row" style="margin-top:6px"><button class="btn ghost" id="setLocalTest" type="button" style="flex:0;padding:8px 16px">🩺 体检（探服务 + 按显卡给建议）</button></div>
      <div id="setLocalOut" class="modal-hint" style="margin:8px 0 0;white-space:pre-wrap"></div>
    </fieldset>
    <fieldset class="field" style="border:1px solid var(--border,#333);border-radius:8px;padding:10px 12px">
      <legend style="padding:0 6px;font-size:13px;opacity:.8">🎨 出图后端（封面底图 / 书名实验）</legend>
      <div class="modal-hint" style="margin:0 0 8px">
        本项目封面的书名是后期叠上去的、底图要求<b>干净无字</b>，所以本地用 SDXL 系就够，
        不必为「中文文字渲染」去上 20B 的 Qwen-Image（那项优势这里恰好用不到，却要多占十几 G 磁盘）。
      </div>
      <label class="field"><span>后端</span><select id="setImgBackend">
        <option value="gemini" ${(c.image?.backend || 'gemini') === 'gemini' ? 'selected' : ''}>Google Imagen（要 key + 代理 · 按张计费）</option>
        <option value="local" ${c.image?.backend === 'local' ? 'selected' : ''}>本机出图（免费 · 断网可用 · 不限张数）</option>
      </select></label>
      <label class="field"><span>本地出图服务</span><select id="setImgLocal">
        <option value="comfy" ${(c.image?.localBackend || 'comfy') === 'comfy' ? 'selected' : ''}>ComfyUI（推荐）</option>
        <option value="a1111" ${c.image?.localBackend === 'a1111' ? 'selected' : ''}>SD WebUI / Forge（启动要带 --api）</option>
      </select></label>
      <label class="field"><span>ComfyUI 地址</span>
        <input id="setComfyUrl" value="${esc(c.image?.comfy?.baseUrl || 'http://127.0.0.1:8188')}" placeholder="http://127.0.0.1:8188"></label>
      <label class="field"><span>出图模型 preset</span><select id="setComfyPreset">
        <option value="sdxl" ${(c.image?.comfy?.preset || 'sdxl') === 'sdxl' ? 'selected' : ''}>SDXL 系（≈6.5GB · 省盘 · 够用）</option>
        <option value="qwen-image" ${c.image?.comfy?.preset === 'qwen-image' ? 'selected' : ''}>Qwen-Image（≈20GB · 画面最强 · 吃中文提示词）</option>
      </select></label>
      <label class="field"><span>SDXL 大模型文件名（要与 ComfyUI/models/checkpoints 下一致）</span>
        <input id="setComfyCkpt" value="${esc(c.image?.comfy?.ckpt || 'sd_xl_base_1.0.safetensors')}"></label>
      <label class="field"><span>自定义工作流 JSON（可选 · ComfyUI「导出(API)」· 用 %prompt% %negative% %seed% %width% %height% 占位）</span>
        <input id="setComfyWf" value="${esc(c.image?.comfy?.workflowFile || '')}" placeholder="留空=用上面的 preset"></label>
      <div class="btn-row" style="margin-top:6px"><button class="btn ghost" id="setImgTest" type="button" style="flex:0;padding:8px 16px">🔌 测试出图服务连接</button></div>
      <div id="setImgOut" class="modal-hint" style="margin:8px 0 0;white-space:pre-wrap"></div>
    </fieldset>
    <fieldset class="field" style="border:1px solid var(--border,#333);border-radius:8px;padding:10px 12px">
      <legend style="padding:0 6px;font-size:13px;opacity:.8">🎙️ 改编视频配音引擎（三家云端爆款 CV + 本机免费 · 自由切换）</legend>
      <div class="modal-hint" style="margin:0 0 8px">
        填哪家 Key 就能用哪家的顶级网感声优；每个角色还可在「① 资产定妆」里单独挑选 CV 音色并现场试听。留空不覆盖已保存的 Key。
      </div>
      <label class="field"><span>默认配音引擎</span>
        <select id="setVidTtsProv">
          <option value="auto" ${(c.video?.tts?.provider || 'auto') === 'auto' ? 'selected' : ''}>✨ 自动择优（优先已配云端 CV，无 Key 兜底本机 IndexTTS2）</option>
          <option value="minimax" ${c.video?.tts?.provider === 'minimax' ? 'selected' : ''}>🎭 MiniMax 海螺语音（番剧/短剧演技最强 · ¥2–3.5/万字）</option>
          <option value="dashscope" ${c.video?.tts?.provider === 'dashscope' ? 'selected' : ''}>💰 阿里云百炼 Qwen-TTS（最便宜 · ¥0.8/万字）</option>
          <option value="doubao" ${c.video?.tts?.provider === 'doubao' ? 'selected' : ''}>🔥 火山引擎豆包语音（抖音网感同源 · ¥5.0/万字）</option>
          <option value="local" ${c.video?.tts?.provider === 'local' ? 'selected' : ''}>🖥️ 本机 IndexTTS2（完全免费 · 断网离线）</option>
        </select>
      </label>
      <label class="field"><span>MiniMax 海螺语音 API Key（platform.minimaxi.com）</span>
        <input id="setTtsMinimaxKey" type="password" autocomplete="off" placeholder="${c.video?.tts?.minimax?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <label class="field"><span>MiniMax 语音模型</span>
          <select id="setTtsMinimaxModel">
            <option value="speech-02-hd" ${(c.video?.tts?.minimax?.model || 'speech-02-hd') === 'speech-02-hd' ? 'selected' : ''}>speech-02-hd（高表现力 · ¥3.5/万字）</option>
            <option value="speech-02-turbo" ${c.video?.tts?.minimax?.model === 'speech-02-turbo' ? 'selected' : ''}>speech-02-turbo（高性价比 · ¥2.0/万字）</option>
          </select>
        </label>
        <label class="field"><span>MiniMax GroupId（新版可留空）</span>
          <input id="setTtsMinimaxGroup" value="${esc(c.video?.tts?.minimax?.groupId || '')}" placeholder="选填"></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px">
        <label class="field"><span>阿里云 Qwen-TTS Key（留空自动复用上方通义 DashScope Key）</span>
          <input id="setTtsDashKey" type="password" autocomplete="off" placeholder="${c.video?.tts?.dashscope?.hasKey ? '***已设置/已复用（留空不改）***' : '未设置'}"></label>
        <label class="field"><span>阿里云语音模型</span>
          <input id="setTtsDashModel" value="${esc(c.video?.tts?.dashscope?.model || 'qwen3-tts-flash')}" placeholder="qwen3-tts-flash"></label>
      </div>
      <div style="display:grid;grid-template-columns:1fr 1fr 1fr;gap:8px">
        <label class="field"><span>火山豆包 AppID</span>
          <input id="setTtsDoubaoApp" value="${esc(c.video?.tts?.doubao?.appId || '')}" placeholder="控制台 AppID"></label>
        <label class="field"><span>火山豆包 AccessToken</span>
          <input id="setTtsDoubaoToken" type="password" autocomplete="off" placeholder="${c.video?.tts?.doubao?.hasKey ? '***已设置（留空不改）***' : '未设置'}"></label>
        <label class="field"><span>火山豆包 Cluster</span>
          <input id="setTtsDoubaoCluster" value="${esc(c.video?.tts?.doubao?.cluster || 'volcano_tts')}" placeholder="volcano_tts"></label>
      </div>
    </fieldset>
    <fieldset class="field" style="border:1px solid var(--border,#333);border-radius:8px;padding:10px 12px">
      <legend style="padding:0 6px;font-size:13px;opacity:.8">🎬 改编视频引擎（MiniMax H3 + IndexTTS）</legend>
      <label class="field"><span>ComfyUI 地址（仅本机 loopback）</span>
        <input id="setVidComfyUrl" value="${esc(c.video?.comfyUrl || 'http://127.0.0.1:8188')}"></label>
      <label class="field"><span>H3 模型目录</span>
        <input id="setVidModelRoot" value="${esc(c.video?.modelRoot || 'D:/AI/models/minimax-h3')}"></label>
      <label class="field"><span>IndexTTS 目录</span>
        <input id="setVidTtsRoot" value="${esc(c.video?.ttsRoot || 'D:/AI/codex-tools/index-tts')}"></label>
      <label class="field"><span>旁白参考音色文件（可选 · wav/mp3）</span>
        <input id="setVidTtsRef" value="${esc(c.video?.ttsRefAudio || '')}" placeholder="留空则只保留 H3 原生音轨"></label>
      <div class="btn-row" style="margin-top:6px"><button class="btn ghost" id="setVidTest" type="button" style="flex:0;padding:8px 16px">🩺 检测视频引擎</button></div>
      <div id="setVidOut" class="modal-hint" style="margin:8px 0 0;white-space:pre-wrap"></div>
    </fieldset>
    <label class="field"><span>代理</span><select id="setProxy">
      <option value="on" ${c.enableProxy ? 'selected' : ''}>开（继承 ~/.unterm/proxy.json，无则用下方地址）</option>
      <option value="off" ${!c.enableProxy ? 'selected' : ''}>关</option></select></label>
    <label class="field"><span>代理地址兜底（可选 · 未装独立版 Unterm 时给 shell agent 注入）</span>
      <input id="setProxyUrl" value="${esc(c.proxyUrl || '')}" placeholder="留空=自动读取 ~/.unterm/proxy.json；无 Unterm 时可填如 http://127.0.0.1:7897"></label>
    <label class="field"><span>Autopilot 自动监控应答</span><select id="setAuto">
      <option value="on" ${c.autopilot?.enabled ? 'selected' : ''}>开</option>
      <option value="off" ${!c.autopilot?.enabled ? 'selected' : ''}>关</option></select></label>
    <label class="field"><span>自动续写上限（每会话）</span><input id="setMax" type="number" value="${c.autopilot?.maxAutoContinue ?? 40}"></label>
    <label class="field"><span>每几批做一次全文逻辑自检（0=关闭）</span><input id="setFullCheck" type="number" value="${c.autopilot?.fullCheckEvery ?? 5}"></label>
    <label class="field"><span>上下文达多少 token 就重开新会话省钱（0=关闭；claude 精确，建议 12万~20万）</span><input id="setFreshCtx" type="number" value="${c.autopilot?.freshContextLimit ?? 180000}"></label>
    <div class="modal-hint" style="margin:-2px 0 4px">连续写时同一会话上下文越堆越大、每批都被重发（缓存还会过期→全价）。到阈值就停旧会话、靠 continuity_ledger 重开新窗口续写，省 token。太小会频繁重开反而更费。</div>
    <div class="btn-row"><button class="btn primary" id="setSave" style="flex:0;padding:10px 22px">保存</button></div>`;
  $('#setSave').addEventListener('click', async () => {
    const patch = {
      workspace: $('#setWs').value.trim(), defaultModel: $('#setModel').value,
      enableProxy: $('#setProxy').value === 'on',
      proxyUrl: $('#setProxyUrl').value.trim(),
      autopilot: {
        enabled: $('#setAuto').value === 'on',
        maxAutoContinue: Number($('#setMax').value) || 40,
        fullCheckEvery: Math.max(0, Number($('#setFullCheck').value) || 0),
        freshContextLimit: Math.max(0, Number($('#setFreshCtx').value) || 0),
      },
    };
    // API 模型 key/model：只把【填了的】发上去（空 key 不覆盖已存的）
    const apiPatch = {};
    const zk = $('#setZhipuKey').value.trim(); const zm = $('#setZhipuModel').value.trim();
    if (zk || zm) { apiPatch.zhipu = {}; if (zk) apiPatch.zhipu.apiKey = zk; if (zm) apiPatch.zhipu.model = zm; }
    const dk = $('#setDsKey').value.trim(); if (dk) apiPatch.deepseek = { apiKey: dk };
    const ak = $('#setDashKey').value.trim(); if (ak) apiPatch.dashscope = { apiKey: ak };
    // 豆包：key 和接入点 ID 分开填（接入点是明文，可以直接看见和改）
    const blK = $('#setBlKey').value.trim(); const blM = $('#setBlModel').value.trim();
    if (blK || blM) { apiPatch.bailian = {}; if (blK) apiPatch.bailian.apiKey = blK; if (blM) apiPatch.bailian.model = blM; }
    const arkK = $('#setArkKey').value.trim(); const arkE = $('#setArkEp').value.trim();
    if (arkK || arkE) { apiPatch.doubao = {}; if (arkK) apiPatch.doubao.apiKey = arkK; apiPatch.doubao.model = arkE; }
    const kk = $('#setKimiKey').value.trim(); if (kk) apiPatch.moonshot = { apiKey: kk };
    const ek = $('#setErnieKey').value.trim(); if (ek) apiPatch.ernie = { apiKey: ek };
    // 本地模型：没有 key 的概念，地址/模型/上下文都是明文，直接整块提交
    apiPatch.local = {
      baseUrl: $('#setLocalUrl').value.trim() || 'http://127.0.0.1:11434/v1',
      model: $('#setLocalModel').value.trim() || 'qwen3:14b',
      numCtx: Math.max(2048, Number($('#setLocalCtx').value) || 16384),
    };
    if (Object.keys(apiPatch).length) patch.api = apiPatch;
    patch.image = {
      backend: $('#setImgBackend').value,
      localBackend: $('#setImgLocal').value,
      comfy: {
        baseUrl: $('#setComfyUrl').value.trim() || 'http://127.0.0.1:8188',
        preset: $('#setComfyPreset').value,
        ckpt: $('#setComfyCkpt').value.trim(),
        workflowFile: $('#setComfyWf').value.trim(),
      },
    };
    const vTtsPatch = {
      provider: $('#setVidTtsProv')?.value || 'auto',
      minimax: {
        model: $('#setTtsMinimaxModel')?.value || 'speech-02-hd',
        groupId: $('#setTtsMinimaxGroup')?.value.trim() || '',
      },
      dashscope: {
        model: $('#setTtsDashModel')?.value.trim() || 'qwen3-tts-flash',
      },
      doubao: {
        appId: $('#setTtsDoubaoApp')?.value.trim() || '',
        cluster: $('#setTtsDoubaoCluster')?.value.trim() || 'volcano_tts',
      },
    };
    const mmKey = $('#setTtsMinimaxKey')?.value.trim(); if (mmKey) vTtsPatch.minimax.apiKey = mmKey;
    const dsTtsKey = $('#setTtsDashKey')?.value.trim(); if (dsTtsKey) vTtsPatch.dashscope.apiKey = dsTtsKey;
    const dbTok = $('#setTtsDoubaoToken')?.value.trim(); if (dbTok) vTtsPatch.doubao.token = dbTok;
    patch.video = {
      comfyUrl: $('#setVidComfyUrl').value.trim() || 'http://127.0.0.1:8188',
      modelRoot: $('#setVidModelRoot').value.trim() || 'D:/AI/models/minimax-h3',
      ttsRoot: $('#setVidTtsRoot').value.trim() || 'D:/AI/codex-tools/index-tts',
      ttsRefAudio: $('#setVidTtsRef').value.trim(),
      tts: vTtsPatch,
    };
    try { STATE.config = await api('/api/config', 'POST', { patch }); fillModels(); toast('设置已保存'); }
    catch (e) { toast(e.message); }
  });
  // 🩺 本地模型体检：探服务在不在、装了哪些模型，并按这块卡给出选型建议+安装命令。
  // 本地部署最劝退的不是装，是「装哪个/装多大/为什么这么慢」——这个按钮把它一次答完。
  $('#setLocalTest')?.addEventListener('click', async () => {
    const out = $('#setLocalOut'); out.textContent = '⏳ 体检中…';
    try {
      const h = await api('/api/local/health', 'POST', {});
      const L = [];
      L.push(h.gpu?.ok ? `✅ 显卡：${h.gpu.name} ${(h.gpu.totalMb / 1024).toFixed(0)}G 显存（空闲 ${(h.gpu.freeMb / 1024).toFixed(1)}G）`
                       : `❌ 显卡：${h.gpu?.reason || '未检测到'}`);
      if (h.text?.ok) {
        L.push(`✅ 文本服务：${h.text.kind === 'ollama' ? 'Ollama' : 'OpenAI 兼容'} @ ${h.text.baseUrl}`);
        L.push(h.text.models?.length ? `   已装：${h.text.models.map(m => m.name + (m.sizeText ? '(' + m.sizeText + ')' : '')).slice(0, 8).join('、')}`
                                     : '   （还没装任何模型）');
      } else L.push(`❌ 文本服务：${h.text?.error || '不可用'}`);
      L.push(h.image?.ok ? `✅ 出图服务：${h.image.info}` : `❌ 出图服务：${h.image?.error || '不可用'}`);
      const rt = h.recommend?.text?.pick, ri = h.recommend?.image;
      if (rt) L.push(`\n📝 写作推荐：${rt.model}（${rt.size}）— ${rt.note}\n   装：ollama pull ${rt.model}`);
      if (ri) L.push(`🎨 出图推荐：${ri.pick} — ${ri.note}`);
      out.textContent = L.join('\n');
    } catch (e) { out.textContent = '❌ ' + e.message; }
  });
  $('#setImgTest')?.addEventListener('click', async () => {
    const out = $('#setImgOut'); out.textContent = '⏳ 连接中…';
    const backend = $('#setImgLocal').value;
    try {
      const r = await api('/api/local/probe-image', 'POST', { backend, baseUrl: backend === 'comfy' ? $('#setComfyUrl').value.trim() : undefined });
      out.textContent = r.ok ? `✅ 已连上 ${backend === 'a1111' ? 'SD WebUI' : 'ComfyUI'} @ ${r.baseUrl}｜${r.info}${r.models?.length ? '｜模型：' + r.models.slice(0, 5).join('、') : ''}`
                             : `❌ ${r.error}`;
    } catch (e) { out.textContent = '❌ ' + e.message; }
  });
  $('#setVidTest')?.addEventListener('click', async () => {
    const out = $('#setVidOut'); out.textContent = '⏳ 检测中…';
    try {
      const r = await api('/api/local/probe-video', 'POST', {
        video: {
          comfyUrl: $('#setVidComfyUrl').value.trim(),
          modelRoot: $('#setVidModelRoot').value.trim(),
          ttsRoot: $('#setVidTtsRoot').value.trim(),
        },
      });
      const c = r.checks || {};
      const lines = [
        `显卡: ${c.gpu?.ok ? '✅' : '❌'} ${c.gpu?.detail || ''}`,
        `内存: ${c.ram?.ok ? '✅' : '⚠️'} ${c.ram?.detail || ''}`,
        `ComfyUI: ${c.comfy?.ok ? '✅' : '❌'} ${c.comfy?.detail || ''}`,
        `H3 模型: ${c.models?.ok ? '✅' : '❌'} ${c.models?.detail || ''}`,
        `IndexTTS: ${c.tts?.ok ? '✅' : '⚠️ 未找到'} ${c.tts?.detail || ''}`,
        `ffmpeg/ffprobe: ${c.ffmpeg?.ok && c.ffprobe?.ok ? '✅ 可用' : '❌ 缺失'}`,
      ];
      for (const b of (r.blockers || [])) lines.push(`🚫 ${b}`);
      for (const w of (r.warnings || [])) lines.push(`⚠️ ${w}`);
      out.textContent = lines.join('\n');
    } catch (e) { out.textContent = '❌ ' + e.message; }
  });
  // 书库目录：原生文件夹选择器（桌面应用用 Tauri 对话框；浏览器回退到手填路径）
  $('#setWsPick').addEventListener('click', async () => {
    let dir = null;
    if (HAS_TAURI) {
      try { dir = await tauriInvoke('pick_folder'); }
      catch (e) { toast('打开目录选择器失败：' + e.message); return; }
      if (!dir) return;   // 用户取消
    } else {
      dir = window.prompt('输入书库目录的完整路径：', $('#setWs').value || '');
      if (dir == null) return;
      dir = dir.trim(); if (!dir) return;
    }
    $('#setWs').value = dir;
    try { STATE.config = await api('/api/config', 'POST', { patch: { workspace: dir } }); toast('书库目录已设为 ' + dir); }
    catch (e) { toast('保存失败：' + e.message); }
  });
  $('#setWsOpen').addEventListener('click', async () => {
    try { const r = await api('/api/open-path', 'POST', { path: $('#setWs').value.trim() }); toast('已在文件管理器打开：' + r.dir); }
    catch (e) { toast(e.message); }
  });
}

// ---------- 环境 ----------
async function renderEnv() {
  const box = $('#env'); box.innerHTML = '<div class="env-row"><span class="k">检测中…</span></div>';
  let e;
  try { e = await api('/api/env'); }
  catch (err) { box.innerHTML = `<div class="env-row"><span class="k">引擎未连接</span><span class="v">${esc(err.message)}</span></div>`; return; }
  box.innerHTML = '';
  // 操作条（可执行的操作）
  const bar = el('div', 'btn-row'); bar.style.marginBottom = '12px';
  bar.innerHTML = `<button class="btn" id="envReload">🔄 重新检测</button>
    <button class="btn" id="envOpenWs">📂 打开书库目录</button>
    <button class="btn ghost" id="envToSettings">⚙️ 去设置</button>`;
  box.appendChild(bar);
  const ok = (b) => b ? '✔ ' : '✖ ';
  const uz = e.unzoo || {};
  const rows = [
    ['平台', esc(e.platform)],
    ['内置终端引擎 (Unterm Core)', e.untermCore
      ? `✔ 已就绪 (${esc(e.untermCore)})${e.untermEmbedded ? ' · 客户端内置免安装' : ''}`
      : '✖ 未找到'],
    ['Unterm 可视化客户端', e.untermExe
      ? `✔ ${esc(e.untermExe)}${e.untermVersion ? '  [' + esc(e.untermVersion) + ']' : ''} <button class="btn tiny" id="envLaunchUnterm" style="margin-left:8px">🚀 启动窗口</button>`
      : `⚪ 未安装（不影响后台写作，内置 Core 已接管） <a class="btn tiny primary" href="${esc(e.untermDownloadUrl || 'https://github.com/zhitongblog/unterm/releases/latest')}" target="_blank" rel="noopener" style="margin-left:8px;text-decoration:none;">⬇️ 下载 Unterm</a>`],
    ['Unterm CLI', esc(e.untermCli || '✖ 未找到')],
    ['Unzoo AI 浏览器', uz.running
      ? `✔ 运行中 (${esc(uz.baseUrl || 'http://127.0.0.1:9399')})${uz.appPath ? ' · ' + esc(uz.appPath) : ''}`
      : (uz.installed
        ? `⚪ 已安装但未启动 (${esc(uz.appPath)}) <button class="btn tiny primary" id="envLaunchUnzoo" style="margin-left:8px">🚀 一键启动 Unzoo</button>`
        : `✖ 未安装（番茄发布/流量分析/拆书/网页模型需要） <a class="btn tiny primary" href="${esc(uz.downloadUrl || 'https://unzoo.ai/download')}" target="_blank" rel="noopener" style="margin-left:8px;text-decoration:none;">⬇️ 下载 Unzoo</a> <a class="btn tiny ghost" href="${esc(uz.githubUrl || 'https://github.com/zhitongblog/unzooai-skills/releases')}" target="_blank" rel="noopener" style="margin-left:4px;text-decoration:none;">GitHub</a>`)],
  ];
  for (const m of e.models) {
    const a = m.auth;
    if (a && a.supported) {
      if (!m.available) {
        rows.push([esc(m.name), `✖ 未安装 <button class="btn tiny env-auth-btn" data-model="${esc(m.id)}" style="margin-left:8px">📦 安装指引</button>`]);
      } else if (a.loggedIn) {
        rows.push([esc(m.name), `✔ 已就绪 · ${esc(a.detail || '已登录')} (${esc(m.path)}) <button class="btn tiny ghost env-auth-btn" data-model="${esc(m.id)}" style="margin-left:8px">🔑 切换/重登</button>`]);
      } else {
        rows.push([esc(m.name), `⚠️ 已安装但未登录 (${esc(m.path)}) <button class="btn tiny primary env-auth-btn" data-model="${esc(m.id)}" style="margin-left:8px">🔑 去登录</button>`]);
      }
    } else {
      rows.push([esc(m.name), esc(ok(m.available) + (m.path || '未安装'))]);
    }
  }
  rows.push(['运行中实例', esc(e.instances.map(i => `${i.id}${i.headless ? '(内置无头)' : ''}(v${i.version})`).join('、') || '无')]);
  rows.push(['代理', esc(e.proxy.enabled ? ('开 · ' + (e.proxy.url || '(未配置)')) : '关')]);
  rows.push(['书库目录', esc(ok(e.workspaceExists) + (e.workspace || '—'))]);
  for (const [k, vHtml] of rows) {
    const r = el('div', 'env-row'); r.innerHTML = `<span class="k">${k}</span><span class="v">${vHtml}</span>`; box.appendChild(r);
  }
  box.querySelectorAll('.env-auth-btn').forEach(btn => {
    btn.addEventListener('click', () => openAuthGuide(btn.dataset.model, { onDone: renderEnv }));
  });
  $('#envLaunchUnterm')?.addEventListener('click', async () => {
    try { await api('/api/companion/launch', 'POST', { target: 'unterm' }); toast('已启动 Unterm'); setTimeout(renderEnv, 2000); }
    catch (err) { toast(err.message); }
  });
  $('#envLaunchUnzoo')?.addEventListener('click', async () => {
    try { await api('/api/companion/launch', 'POST', { target: 'unzoo' }); toast('已启动 Unzoo 浏览器'); setTimeout(renderEnv, 2500); }
    catch (err) { toast(err.message); }
  });
  $('#envReload').addEventListener('click', async () => {
    try { const b = await api('/api/bootstrap'); STATE = { ...STATE, ...b }; } catch {}
    renderEnv(); toast('已重新检测');
  });
  $('#envOpenWs').addEventListener('click', async () => {
    try { const r = await api('/api/open-path', 'POST', { path: e.workspace }); toast('已打开：' + r.dir); }
    catch (err) { toast(err.message); }
  });
  $('#envToSettings').addEventListener('click', () => showView('settings'));
}

boot();
setInterval(() => { if (!$('#view-shelf').classList.contains('hidden')) refresh(); }, 5000);

// ── 抽屉开合记忆 ─────────────────────────────────────────
// 「接着写」默认展开（日常主路径），其余默认收起但【记住你上次的选择】——
// 每次进来都要重新展开一遍，等于把收纳的好处又还回去了。
// localStorage 可能被禁用/隐私模式抛错，一律兜住：记不住不是错，崩了才是。
const DRAWER_DEFAULT_OPEN = { dwWrite: true, dwCheck: false, dwLook: false, dwShip: false, dwSettings: false };
function initDrawers() {
  for (const [id, defOpen] of Object.entries(DRAWER_DEFAULT_OPEN)) {
    const el = document.getElementById(id);
    if (!el) continue;
    let saved = null;
    try {
      saved = localStorage.getItem('storyalter:drawer:' + id);
      if (saved === null) saved = localStorage.getItem('novelstudio:drawer:' + id);
    } catch {}
    el.open = saved === null ? defOpen : saved === '1';
    el.addEventListener('toggle', () => {
      try { localStorage.setItem('storyalter:drawer:' + id, el.open ? '1' : '0'); } catch {}
    });
  }
}
initDrawers();

// 任务条初始态：空闲（.idle）。DOM 若还没到位（index.html 那边正在加），
// DOMContentLoaded 再补一次；两次都拿不到就静默算了，不影响其余功能。
taskRender();
if (typeof document !== 'undefined' && document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', taskRender, { once: true });
}

// 内置交互终端：把输入/快捷键转发到后台 unterm-core PTY
async function sendTerminalRaw(text) {
  if (!CUR) return;
  try { await api('/api/terminal/input', 'POST', { book: CUR.slug, text }); }
  catch (e) { toast('终端输入失败：' + e.message); }
}
$('#mirrorSendBtn')?.addEventListener('click', () => {
  const inp = $('#mirrorInput'); if (!inp) return;
  const v = inp.value; inp.value = '';
  sendTerminalRaw(v + '\r');
});
$('#mirrorInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('#mirrorSendBtn')?.click(); }
});
document.querySelectorAll('#mirrorTermBar [data-tkey]').forEach((b) => {
  b.addEventListener('click', () => {
    const raw = b.dataset.tkey.replace(/\\r/g, '\r').replace(/\\x1b/g, '\x1b').replace(/\\x03/g, '\x03');
    sendTerminalRaw(raw);
  });
});

// ── CLI 登录/安装引导 ─────────────────────────────────────────
function isAuthErrorText(msg) {
  return /(not authenticated|authentication (failed|required|expired)|failed to authenticate|401 unauthorized|please (log ?in|sign ?in)|eligibility check failed|userinfo": EOF|未登录|请先登录|未检测到.*登录)/i.test(String(msg || ''));
}

let AUTH_GUIDE_STATE = { modelId: null, sessionId: null, timer: null, onDone: null };

async function closeAuthGuide() {
  if (AUTH_GUIDE_STATE.timer) { clearInterval(AUTH_GUIDE_STATE.timer); AUTH_GUIDE_STATE.timer = null; }
  const sid = AUTH_GUIDE_STATE.sessionId;
  AUTH_GUIDE_STATE.sessionId = null;
  if (sid) { try { await api('/api/auth/close', 'POST', { id: sid }); } catch {} }
  $('#authGuideModal')?.classList.add('hidden');
}

async function refreshAuthGuideStatus() {
  const mId = AUTH_GUIDE_STATE.modelId;
  if (!mId) return null;
  $('#authGuideErr').textContent = '';
  const r = await api('/api/auth/status?model=' + encodeURIComponent(mId));
  const m = r.model || {};
  const a = m.auth || {};
  const p = r.proxy || {};
  $('#authGuideTitle').textContent = `🔑 ${m.name || mId} 登录引导`;
  if (!m.available) {
    $('#authGuideInfo').textContent = `当前本机尚未安装 ${m.name || mId} CLI。`;
    $('#authInstallBox').classList.remove('hidden');
    $('#authInstallCmd').textContent = a.installCmd || `请先安装 ${mId} CLI`;
    const noteEl = $('#authInstallNote');
    if (noteEl) noteEl.textContent = a.note || '';
    const runnable = /^(npm|curl|irm|winget|brew|pip3?|apt|dnf|pacman)\b/.test(String(a.installCmd || '').trim());
    $('#authInstallBtn')?.classList.toggle('hidden', !runnable);
    $('#authCopyCmdBtn')?.classList.toggle('hidden', !a.installCmd);
    $('#authStartBtn').classList.add('hidden');
  } else if (a.loggedIn) {
    $('#authGuideInfo').textContent = `✅ ${a.detail || '已登录'}（可直接开始写作，也可重新启动终端切换账号）`;
    $('#authInstallBox').classList.add('hidden');
    $('#authStartBtn').classList.remove('hidden');
    $('#authStartBtn').textContent = '🔑 在内置终端切换/重新登录';
  } else {
    $('#authGuideInfo').textContent = `${a.note || '检测到尚未登录。点击下方按钮将在内置终端中启动登录流程，按提示在浏览器完成授权即可。'}`;
    $('#authInstallBox').classList.add('hidden');
    $('#authStartBtn').classList.remove('hidden');
    $('#authStartBtn').textContent = '🔑 一键在内置终端登录';
  }
  const showProxyWarn = !!a.needsProxy && (!p.enabled || !p.url);
  const warn = $('#authGuideProxyWarn');
  warn.classList.toggle('hidden', !showProxyWarn);
  if (showProxyWarn) {
    warn.textContent = '⚠️ 当前未开启代理，海外 CLI 登录可能卡在网络验证或报错 EOF，建议先去「设置」开启代理。';
  }
  $('#authToSettingsBtn').classList.toggle('hidden', !showProxyWarn);
  return r;
}

async function openAuthGuide(modelId, { onDone = null } = {}) {
  await closeAuthGuide();
  AUTH_GUIDE_STATE = { modelId, sessionId: null, timer: null, onDone };
  $('#authTermWrap').classList.add('hidden');
  $('#authTermScreen').textContent = '';
  $('#authUrlBtn').classList.add('hidden');
  $('#authGuideErr').textContent = '';
  $('#authGuideModal').classList.remove('hidden');
  try { await refreshAuthGuideStatus(); } catch (e) { $('#authGuideErr').textContent = e.message; }
}

async function ensureModelAuthReady(modelId, onReady = null) {
  try {
    const r = await api('/api/auth/status?model=' + encodeURIComponent(modelId));
    const a = r?.model?.auth;
    if (!a || !a.supported || (r.model?.available && a.loggedIn)) return true;
    await openAuthGuide(modelId, { onDone: onReady });
    return false;
  } catch {
    return true;
  }
}

$('#authGuideClose')?.addEventListener('click', closeAuthGuide);
$('#authRecheckBtn')?.addEventListener('click', async () => {
  try {
    const r = await refreshAuthGuideStatus();
    if (r?.model?.available && r?.model?.auth?.loggedIn) {
      toast('已检测到登录成功');
      const cb = AUTH_GUIDE_STATE.onDone;
      await closeAuthGuide();
      if (cb) cb();
    }
  } catch (e) { $('#authGuideErr').textContent = e.message; }
});
$('#authToSettingsBtn')?.addEventListener('click', async () => {
  await closeAuthGuide();
  showView('settings');
});
async function detachAuthSession() {
  if (AUTH_GUIDE_STATE.timer) { clearInterval(AUTH_GUIDE_STATE.timer); AUTH_GUIDE_STATE.timer = null; }
  const sid = AUTH_GUIDE_STATE.sessionId;
  AUTH_GUIDE_STATE.sessionId = null;
  if (sid) { try { await api('/api/auth/close', 'POST', { id: sid }); } catch {} }
}

$('#authStartBtn')?.addEventListener('click', async () => {
  const mId = AUTH_GUIDE_STATE.modelId;
  if (!mId) return;
  const btn = $('#authStartBtn');
  btn.disabled = true; $('#authGuideErr').textContent = '';
  try {
    await detachAuthSession();
    const r = await api('/api/auth/start', 'POST', { model: mId });
    AUTH_GUIDE_STATE.sessionId = r.sessionId;
    $('#authTermWrap').classList.remove('hidden');
    $('#authTermScreen').textContent = '正在启动内置登录终端…\n';
    if (AUTH_GUIDE_STATE.timer) clearInterval(AUTH_GUIDE_STATE.timer);
    AUTH_GUIDE_STATE.timer = setInterval(async () => {
      const sid = AUTH_GUIDE_STATE.sessionId;
      if (!sid) return;
      try {
        const p = await api('/api/auth/poll?id=' + encodeURIComponent(sid));
        const scr = $('#authTermScreen');
        if (p.screen && scr.textContent !== p.screen) {
          scr.textContent = p.screen;
          scr.scrollTop = scr.scrollHeight;
        }
        const urlBtn = $('#authUrlBtn');
        if (p.authUrl) {
          urlBtn.href = p.authUrl;
          urlBtn.classList.remove('hidden');
        }
        if (p.loggedIn) {
          toast(`✅ ${mId} 登录成功！`);
          const cb = AUTH_GUIDE_STATE.onDone;
          await closeAuthGuide();
          if (cb) cb();
        }
      } catch {}
    }, 1000);
  } catch (e) {
    $('#authGuideErr').textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

$('#authCopyCmdBtn')?.addEventListener('click', async () => {
  const txt = $('#authInstallCmd')?.textContent || '';
  if (!txt) return;
  try { await navigator.clipboard.writeText(txt); toast('安装命令已复制，可粘贴到本机终端执行'); }
  catch { toast('复制失败，请手动选中命令复制'); }
});
$('#authInstallBtn')?.addEventListener('click', async () => {
  const mId = AUTH_GUIDE_STATE.modelId;
  if (!mId) return;
  const btn = $('#authInstallBtn');
  btn.disabled = true; $('#authGuideErr').textContent = '';
  try {
    await detachAuthSession();
    const r = await api('/api/auth/install', 'POST', { model: mId });
    AUTH_GUIDE_STATE.sessionId = r.sessionId;
    $('#authTermWrap').classList.remove('hidden');
    $('#authTermScreen').textContent = `正在内置终端执行安装命令：\n${r.installCmd || ''}\n\n安装完成后会自动检测到 CLI。\n`;
    if (AUTH_GUIDE_STATE.timer) clearInterval(AUTH_GUIDE_STATE.timer);
    AUTH_GUIDE_STATE.timer = setInterval(async () => {
      const sid = AUTH_GUIDE_STATE.sessionId;
      if (!sid) return;
      try {
        const p = await api('/api/auth/poll?id=' + encodeURIComponent(sid));
        const scr = $('#authTermScreen');
        if (p.screen && scr.textContent !== p.screen) {
          scr.textContent = p.screen;
          scr.scrollTop = scr.scrollHeight;
        }
        if (p.installed) {
          if (AUTH_GUIDE_STATE.timer) { clearInterval(AUTH_GUIDE_STATE.timer); AUTH_GUIDE_STATE.timer = null; }
          toast(`✅ ${mId} 安装完成，已检测到 CLI`);
          await refreshAuthGuideStatus();
        }
      } catch {}
    }, 1000);
  } catch (e) {
    $('#authGuideErr').textContent = e.message;
  } finally {
    btn.disabled = false;
  }
});

async function sendAuthTermRaw(text) {
  const sid = AUTH_GUIDE_STATE.sessionId;
  if (!sid) return;
  try { await api('/api/auth/input', 'POST', { id: sid, text }); }
  catch (e) { $('#authGuideErr').textContent = e.message; }
}
$('#authKeyEnter')?.addEventListener('click', () => sendAuthTermRaw('\r'));
$('#authKeyUp')?.addEventListener('click', () => sendAuthTermRaw('\x1b[A'));
$('#authKeyDown')?.addEventListener('click', () => sendAuthTermRaw('\x1b[B'));
$('#authKeyCtrlC')?.addEventListener('click', () => sendAuthTermRaw('\x03'));
$('#authTermSend')?.addEventListener('click', () => {
  const inp = $('#authTermInput'); if (!inp) return;
  const v = inp.value; inp.value = '';
  sendAuthTermRaw(v + '\r');
});
$('#authTermInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); $('#authTermSend')?.click(); }
});

// ── Unzoo 样书 TXT 采集与写作分身训练库（Corpus & StoryAlter） ──────────────────
let CORPUS_STATE = { root: '', items: [], alters: {}, filter: 'all', previewFile: '' };

$('#btnCorpusCenter')?.addEventListener('click', () => showView('corpus'));
$('#btnCorpusFromWrite')?.addEventListener('click', () => {
  showView('corpus');
  setTimeout(() => {
    const sel = $('#cpTargetBook');
    if (sel && CUR?.slug) sel.value = CUR.slug;
  }, 100);
});
$('#cpRefreshBtn')?.addEventListener('click', () => renderCorpusView());

document.querySelectorAll('#cpFilterSeg [data-cp-filter]').forEach(btn => {
  btn.addEventListener('click', () => {
    CORPUS_STATE.filter = btn.dataset.cpFilter || 'all';
    document.querySelectorAll('#cpFilterSeg [data-cp-filter]').forEach(b => b.classList.toggle('on', b === btn));
    renderCorpusList();
  });
});

async function renderCorpusView() {
  try {
    const r = await api('/api/corpus/list');
    CORPUS_STATE.root = r.root || '';
    CORPUS_STATE.items = r.items || [];
    CORPUS_STATE.alters = r.alters || {};
    const badge = $('#cpRootBadge');
    if (badge && CORPUS_STATE.root) badge.textContent = CORPUS_STATE.root;

    const sel = $('#cpTargetBook');
    if (sel) {
      const prev = sel.value || (CUR && CUR.slug) || '';
      sel.innerHTML = (STATE.books || []).map(b =>
        `<option value="${esc(b.slug)}">《${esc(b.title)}》(${b.stats?.chapters || 0}章)</option>`
      ).join('');
      if (prev && (STATE.books || []).some(b => b.slug === prev)) sel.value = prev;
    }
    if (r.service) updateCorpusServiceUI(r.service);
    renderCorpusList();
    renderGlobalAltersGrid();
  } catch (e) {
    toast('加载语料库失败：' + e.message);
  }
}

let CORPUS_SVC_TIMER = null;

function updateCorpusServiceUI(svc) {
  const badge = $('#cpSvcBadge');
  const wrap = $('#cpSvcProgressWrap');
  const stopBtn = $('#cpBtnStopSvc');
  const startBtn = $('#cpBtnStartSvc');
  if (!svc) return;

  if (badge) {
    badge.textContent = svc.running ? `🟢 正在百度采集中 (${svc.completed}/${svc.total})` : (svc.total > 0 ? `✅ 上轮已采集 ${svc.downloaded?.length || 0} 本` : '服务空闲');
  }
  if (stopBtn) stopBtn.classList.toggle('hidden', !svc.running);
  if (startBtn) startBtn.disabled = !!svc.running;

  if (wrap) {
    const hasLogs = (svc.logs && svc.logs.length > 0) || svc.running;
    wrap.classList.toggle('hidden', !hasLogs);
    if (hasLogs) {
      $('#cpSvcTaskText').textContent = svc.running ? (svc.currentTask || '正在通过 Unzoo 百度搜集样书…') : `采集完成（本次入库 ${svc.downloaded?.length || 0} 本 TXT 样书）`;
      $('#cpSvcCountText').textContent = `${svc.completed || 0} / ${svc.total || 0}`;
      const pct = svc.total ? Math.min(100, Math.round((svc.completed / svc.total) * 100)) : 0;
      $('#cpSvcBarFill').style.width = pct + '%';
      const logBox = $('#cpSvcLogBox');
      if (logBox && Array.isArray(svc.logs)) {
        logBox.textContent = svc.logs.slice(-25).map(l => `[${l.time}] ${l.msg}`).join('\n');
        logBox.scrollTop = logBox.scrollHeight;
      }
    }
  }

  if (svc.running && !CORPUS_SVC_TIMER) {
    CORPUS_SVC_TIMER = setInterval(async () => {
      try {
        const sr = await api('/api/corpus/service-status');
        if (sr.items) {
          CORPUS_STATE.items = sr.items;
          renderCorpusList();
        }
        if (sr.service) {
          updateCorpusServiceUI(sr.service);
          if (!sr.service.running) {
            clearInterval(CORPUS_SVC_TIMER);
            CORPUS_SVC_TIMER = null;
            toast(`🎉 自动样书采集服务已完成：新增 ${sr.service.downloaded?.length || 0} 本 TXT 样书！`);
          }
        }
      } catch {}
    }, 2000);
  }
}

document.querySelectorAll('#cpGenrePackBtns [data-cp-pack]').forEach(btn => {
  btn.addEventListener('click', async () => {
    const pack = btn.dataset.cpPack;
    const chaptersPerBook = Number($('#cpSvcChaps')?.value || 6);
    try {
      const body = pack === 'ALL'
        ? { genres: [], booksPerQuery: 1, chaptersPerBook }
        : { genres: [pack], booksPerQuery: 3, chaptersPerBook };
      const r = await api('/api/corpus/service-start', 'POST', body);
      updateCorpusServiceUI(r.status);
      toast(`🚀 已启动【${pack === 'ALL' ? '全题材代表作' : pack}】百度自动寻书下载服务！`);
    } catch (e) { toast(e.message); }
  });
});

$('#cpBtnStartSvc')?.addEventListener('click', async () => {
  const kw = ($('#cpSvcKeywords')?.value || '').trim();
  const chaptersPerBook = Number($('#cpSvcChaps')?.value || 6);
  try {
    const r = await api('/api/corpus/service-start', 'POST', {
      keyword: kw,
      booksPerQuery: 2,
      chaptersPerBook,
    });
    updateCorpusServiceUI(r.status);
    toast('🚀 百度自动寻书下载服务已启动！');
  } catch (e) { toast(e.message); }
});

$('#cpBtnStopSvc')?.addEventListener('click', async () => {
  try {
    const r = await api('/api/corpus/service-stop', 'POST', {});
    updateCorpusServiceUI(r.service);
    toast('⏹ 已发送停止信号');
  } catch (e) { toast(e.message); }
});

function renderCorpusList() {
  const box = $('#cpList');
  if (!box) return;
  const all = CORPUS_STATE.items || [];
  const appCount = all.filter(x => x.approved).length;
  const info = $('#cpCountInfo');
  if (info) info.textContent = `共 ${all.length} 本 TXT 样书 · 已选定 ${appCount} 本作为学习对象`;

  const list = all.filter(x => {
    if (CORPUS_STATE.filter === 'approved') return !!x.approved;
    if (CORPUS_STATE.filter === 'pending') return !x.approved;
    return true;
  });

  if (!list.length) {
    box.innerHTML = `<div class="rd-empty" style="grid-column:1/-1;padding:36px">📭 当前筛选下还没有 TXT 样书语料。<br>请在上方输入小说链接或关键词通过 <b>Unzoo 浏览器</b>一键采集，或导入本地 <code>.txt</code> 小说文件！</div>`;
    return;
  }

  box.innerHTML = list.map(item => {
    const m = item.metrics || {};
    const wan = m.chars >= 10000 ? (m.chars / 10000).toFixed(1) + ' 万字' : (m.chars || 0) + ' 字';
    const isFull = !!m.isFullBook || (m.chars || 0) >= 80000;
    const mbTag = m.sizeMb ? `${m.sizeMb} MB` : '';
    return `
      <div class="book-card" style="display:flex;flex-direction:column;gap:8px;padding:14px;border-color:${item.approved ? 'var(--accent)' : 'var(--line)'}">
        <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:8px">
          <div>
            <div style="font-weight:700;font-size:15px;display:flex;align-items:center;gap:6px;flex-wrap:wrap">
              <span>${item.approved ? '⭐' : '📦'} 《${esc(item.title)}》</span>
              ${isFull ? `<span class="badge" style="background:rgba(31,209,178,.15);color:#1fd1b2">全本TXT${mbTag ? ' · ' + mbTag : ''}</span>` : ''}
              ${item.genre ? `<span class="badge">${esc(item.genre)}</span>` : ''}
            </div>
            <div class="dim-note" style="font-size:11px;margin-top:2px">文件：<code>${esc(item.file)}</code> · 来源：${esc((item.sourceUrl || '本地').slice(0, 48))}</div>
          </div>
          <button class="btn tiny ${item.approved ? 'primary' : ''}" data-cp-approve="${esc(item.file)}" title="由你决定是否将这本小说列入风格学习对象">
            ${item.approved ? '⭐ 已选为学习对象' : '☆ 选为学习对象'}
          </button>
        </div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;font-size:11px">
          <span class="badge">总字数 ${wan}</span>
          <span class="badge">约 ${m.chapterCount || 1} 章</span>
          <span class="badge" title="平均每句汉字数">均句长 ${m.meanSent || '-'} 字</span>
          <span class="badge" title="平均每段汉字数">段长 ${m.avgPara || '-'} 字/段</span>
          <span class="badge" title="含对白的段落占比">对话率 ${Math.round((m.dlgRatio || 0) * 100)}%</span>
        </div>
        <div style="font-size:12px;color:var(--muted);line-height:1.55;background:rgba(127,127,127,.06);padding:8px 10px;border-radius:6px;max-height:66px;overflow:hidden">
          ${esc(item.preview || '')}…
        </div>
        <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:auto;padding-top:4px;flex-wrap:wrap">
          <button class="btn tiny ghost" data-cp-preview="${esc(item.file)}">📖 审阅样章</button>
          <button class="btn tiny primary" data-cp-apply="${esc(item.file)}" title="将这本全本 TXT 的精华样章挂入目标作品的 style_refs/，并自动提炼绑定【三维写作分身】">🎯 让目标书学习此风格+分身</button>
          <button class="btn tiny ghost danger" data-cp-del="${esc(item.file)}" title="从语料库删除此 TXT">🗑️</button>
        </div>
      </div>
    `;
  }).join('');

  box.querySelectorAll('[data-cp-approve]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api('/api/corpus/approve', 'POST', { file: btn.dataset.cpApprove });
        CORPUS_STATE.items = r.items || [];
        renderCorpusList();
        toast(r.item?.approved ? `⭐ 已将《${r.item.title}》选定为风格学习对象` : '已取消选定');
      } catch (e) { toast(e.message); }
    });
  });

  box.querySelectorAll('[data-cp-preview]').forEach(btn => {
    btn.addEventListener('click', () => openCorpusPreview(btn.dataset.cpPreview));
  });

  box.querySelectorAll('[data-cp-apply]').forEach(btn => {
    btn.addEventListener('click', () => applyCorpusItemToTarget(btn.dataset.cpApply, btn));
  });

  box.querySelectorAll('[data-cp-del]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const f = btn.dataset.cpDel;
      if (!confirm(`确定从语料库删除 ${f} 吗？`)) return;
      try {
        const r = await api('/api/corpus/delete', 'POST', { file: f });
        CORPUS_STATE.items = r.items || [];
        renderCorpusList();
        toast('已删除语料 ' + f);
      } catch (e) { toast(e.message); }
    });
  });
}

function renderGlobalAltersGrid() {
  const box = $('#cpGlobalAlters');
  if (!box) return;
  const entries = Object.values(CORPUS_STATE.alters || {});
  if (!entries.length) {
    box.innerHTML = `<div class="rd-empty">暂无分身</div>`;
    return;
  }
  box.innerHTML = entries.map(a => `
    <div style="padding:12px 14px;border:1px solid var(--line);border-radius:10px;background:var(--bg-elev);display:flex;flex-direction:column;gap:6px">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:8px">
        <div style="font-weight:700;font-size:14px">🎭 ${esc(a.name)}</div>
        <span class="badge">${a.isCustom ? '样书提炼分身' : '内置流派分身'}</span>
      </div>
      <div style="font-size:12px;line-height:1.5;color:var(--muted)">
        <div><b style="color:#1fd1b2">灵魂：</b>${esc(a.soul?.coreValues || '-')}（${esc(a.soul?.emotionalTone || '-')}）</div>
        <div><b style="color:#7d8bff">大脑：</b>${esc(a.brain?.conflictPattern || a.brain?.structurePreference || '-')}</div>
        <div><b style="color:#f59e0b">躯体：</b>${esc(a.body?.proseStyle || '-')}</div>
      </div>
      <div style="display:flex;gap:6px;justify-content:flex-end;margin-top:4px">
        <button class="btn tiny primary" data-al-bind-target="${esc(a.id)}">🔗 绑定到上方目标作品</button>
        ${a.isCustom ? `<button class="btn tiny ghost danger" data-al-del-global="${esc(a.id)}">🗑️</button>` : ''}
      </div>
    </div>
  `).join('');

  box.querySelectorAll('[data-al-bind-target]').forEach(btn => {
    btn.addEventListener('click', async () => {
      const targetSlug = $('#cpTargetBook')?.value || (CUR && CUR.slug);
      if (!targetSlug) return toast('请先选择目标作品');
      try {
        const r = await api('/api/book/alter', 'POST', { book: targetSlug, presetId: btn.dataset.alBindTarget });
        toast(`🎭 已将分身【${r.alter?.name}】绑定到目标作品！`);
      } catch (e) { toast(e.message); }
    });
  });

  box.querySelectorAll('[data-al-del-global]').forEach(btn => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api('/api/alter/global', 'POST', { action: 'delete', id: btn.dataset.alDelGlobal });
        CORPUS_STATE.alters = r.presets || {};
        renderGlobalAltersGrid();
        toast('已移除自定义分身');
      } catch (e) { toast(e.message); }
    });
  });
}

async function runUnzooCorpusGrab(mode, triggerBtn) {
  const val = ($('#cpUrlOrKw')?.value || '').trim();
  const title = ($('#cpCustomTitle')?.value || '').trim();
  const st = $('#cpGrabStatus');
  if (mode === 'url' && !/^https?:\/\//i.test(val)) {
    return toast('按链接抓取请填入以 http:// 或 https:// 开头的小说下载页或 .txt 直链 URL');
  }
  if (mode === 'search' && !val) {
    return toast('请输入要搜索下载的全本小说书名');
  }
  if (triggerBtn) triggerBtn.disabled = true;
  if (st) st.textContent = mode === 'tabs'
    ? '⏳ 正在从 Unzoo 已打开的小说下载标签页提取全本 TXT…'
    : `⏳ 正在驱动 Unzoo 前往全本 TXT 下载站检索并直链拉取《${val || '当前页'}》整本完结 TXT（数百万字，约需 10–30 秒）…`;
  try {
    const r = await api('/api/corpus/download-unzoo', 'POST', {
      mode,
      url: val,
      keyword: val,
      title,
      maxBooks: 1,
    });
    CORPUS_STATE.items = r.items || [];
    renderCorpusList();
    const names = (r.downloaded || []).map(d => {
      const m = d.metrics || {};
      const wan = m.chars >= 10000 ? (m.chars / 10000).toFixed(1) + '万字' : (m.chars || 0) + '字';
      const mb = m.sizeMb ? `${m.sizeMb}MB / ` : '';
      return `《${d.title}》(${mb}${wan})`;
    }).join('、');
    if (st) st.textContent = `✅ 全本 TXT 下载完成：${names}。请在下方列表审阅后决定是否选为学习对象！`;
    toast('📥 全本 TXT 下载成功：' + names);
  } catch (e) {
    if (st) st.textContent = '❌ 采集失败：' + e.message;
    toast('采集失败：' + e.message);
  } finally {
    if (triggerBtn) triggerBtn.disabled = false;
  }
}

$('#cpBtnGrabUrl')?.addEventListener('click', (e) => runUnzooCorpusGrab('url', e.currentTarget));
$('#cpBtnSearch')?.addEventListener('click', (e) => runUnzooCorpusGrab('search', e.currentTarget));
$('#cpBtnGrabTabs')?.addEventListener('click', (e) => runUnzooCorpusGrab('tabs', e.currentTarget));

$('#cpBtnImportLocal')?.addEventListener('click', async () => {
  const inp = $('#cpLocalFile');
  const files = inp?.files;
  if (!files || !files.length) return toast('请先选择本地 .txt 小说文件');
  const genre = ($('#cpLocalGenre')?.value || '').trim();
  let count = 0;
  for (const f of files) {
    const content = await f.text();
    const title = f.name.replace(/\.(txt|md)$/i, '');
    await api('/api/corpus/import', 'POST', { title, genre, content, sourceUrl: '本地TXT导入' });
    count++;
  }
  inp.value = '';
  await renderCorpusView();
  toast(`✅ 已成功导入 ${count} 本本地 TXT 样书到语料库`);
});

async function openCorpusPreview(file) {
  try {
    const r = await api('/api/corpus/read?file=' + encodeURIComponent(file));
    const item = (CORPUS_STATE.items || []).find(x => x.file === file) || { title: file };
    CORPUS_STATE.previewFile = file;
    $('#cppTitle').textContent = `📖 《${item.title}》 (${file})`;
    const m = item.metrics || {};
    $('#cppMeta').textContent = `总字数：${m.chars || r.totalLength} 字 ｜ 约 ${m.chapterCount || 1} 章 ｜ 均句长：${m.meanSent || '-'} 字 ｜ 段长：${m.avgPara || '-'} 字/段 ｜ 对话率：${Math.round((m.dlgRatio || 0) * 100)}%`;
    $('#cppContent').textContent = r.content || '';
    const btnApp = $('#cppBtnToggleApprove');
    if (btnApp) btnApp.textContent = item.approved ? '⭐ 已选为学习对象（点击取消）' : '☆ 选定为风格学习对象';
    $('#corpusPreviewModal')?.classList.remove('hidden');
  } catch (e) { toast(e.message); }
}

$('#cppClose')?.addEventListener('click', () => $('#corpusPreviewModal')?.classList.add('hidden'));
$('#cppBtnClose')?.addEventListener('click', () => $('#corpusPreviewModal')?.classList.add('hidden'));
$('#cppBtnToggleApprove')?.addEventListener('click', async () => {
  if (!CORPUS_STATE.previewFile) return;
  try {
    const r = await api('/api/corpus/approve', 'POST', { file: CORPUS_STATE.previewFile });
    CORPUS_STATE.items = r.items || [];
    renderCorpusList();
    $('#cppBtnToggleApprove').textContent = r.item?.approved ? '⭐ 已选为学习对象（点击取消）' : '☆ 选定为风格学习对象';
    toast(r.item?.approved ? '⭐ 已标记为学习对象' : '已取消标记');
  } catch (e) { toast(e.message); }
});
$('#cppBtnApply')?.addEventListener('click', async (e) => {
  if (!CORPUS_STATE.previewFile) return;
  await applyCorpusItemToTarget(CORPUS_STATE.previewFile, e.currentTarget);
  $('#corpusPreviewModal')?.classList.add('hidden');
});

async function applyCorpusItemToTarget(file, btn) {
  const targetSlug = $('#cpTargetBook')?.value || (CUR && CUR.slug);
  if (!targetSlug) return toast('请先在右上方选择要应用到的目标作品');
  const origText = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '⏳ 正在挂范本并提炼写作分身…'; }
  try {
    const r = await api('/api/corpus/apply', 'POST', {
      file,
      book: targetSlug,
      extractCard: true,
      extractAlter: true,
    });
    CORPUS_STATE.items = r.items || CORPUS_STATE.items;
    CORPUS_STATE.alters = r.alters || CORPUS_STATE.alters;
    renderCorpusList();
    renderGlobalAltersGrid();
    const alterName = r.alterPersona?.name ? ` + 写作分身【${r.alterPersona.name}】` : '';
    toast(`✅ 已将《${r.corpusTitle}》设为文风范本${alterName}！`);
  } catch (e) {
    toast('学习应用失败：' + e.message);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = origText; }
  }
}

// ── 写作分身（StoryAlter Modal）绑定与三维编辑 ──────────────────────────────
let ALTER_MODAL_PRESETS = {};

async function openAlterModal() {
  if (!CUR) return toast('请先进入一本书的工作台');
  $('#alBookTitle').textContent = `《${CUR.title}》`;
  $('#alErr').textContent = '';
  $('#alExtractStatus').textContent = '';
  $('#alterModal')?.classList.remove('hidden');
  try {
    const r = await api('/api/book/alter?book=' + encodeURIComponent(CUR.slug));
    ALTER_MODAL_PRESETS = r.presets || {};
    const sel = $('#alPresetSelect');
    if (sel) {
      sel.innerHTML = Object.values(ALTER_MODAL_PRESETS).map(p =>
        `<option value="${esc(p.id)}">${p.isCustom ? '⭐ ' : '🎭 '}${esc(p.name)}${p.sourceBook ? `（源自《${esc(p.sourceBook)}》）` : ''}</option>`
      ).join('');
    }
    const curAlter = r.alter || Object.values(ALTER_MODAL_PRESETS)[0] || {};
    if (r.alter?.id && sel && ALTER_MODAL_PRESETS[r.alter.id]) sel.value = r.alter.id;
    fillAlterForm(curAlter, !!r.alter);
  } catch (e) {
    $('#alErr').textContent = e.message;
  }
}

function fillAlterForm(a, isBound = true) {
  const soul = a?.soul || {};
  const brain = a?.brain || {};
  const body = a?.body || {};
  const exp = a?.experience || {};
  $('#alName').value = a?.name || '';
  $('#alThemes').value = Array.isArray(soul.themes) ? soul.themes.join('、') : (soul.themes || '');
  $('#alSoulValues').value = soul.coreValues || '';
  $('#alSoulTone').value = soul.emotionalTone || '';
  $('#alBrainStruct').value = brain.structurePreference || '';
  $('#alBrainConflict').value = brain.conflictPattern || '';
  $('#alBrainPayoff').value = brain.satisfactionDesign || '';
  $('#alBodyProse').value = body.proseStyle || '';
  $('#alBodyDialogue').value = body.dialogueHabit || '';
  $('#alBodyDesc').value = body.descriptionPreference || '';

  const statsEl = $('#alExpStats');
  if (statsEl) {
    statsEl.textContent = isBound
      ? `已绑定 · 累计实战 ${exp.totalChapters || 0} 章 · ${exp.totalWords || 0} 字`
      : '尚未绑定分身（点右下角保存即绑定）';
  }
  const rulesBox = $('#alRulesList');
  if (rulesBox) {
    const rules = exp.learnedRules || [];
    rulesBox.innerHTML = rules.length
      ? rules.map(r => `<div style="padding:3px 0">· ${esc(r)}</div>`).join('')
      : '（暂无额外习得经验，可在下方随时补充）';
  }
}

$('#btnAlter')?.addEventListener('click', openAlterModal);
$('#alClose')?.addEventListener('click', () => $('#alterModal')?.classList.add('hidden'));
$('#alCancel')?.addEventListener('click', () => $('#alterModal')?.classList.add('hidden'));

$('#alBtnLoadPreset')?.addEventListener('click', () => {
  const id = $('#alPresetSelect')?.value;
  if (id && ALTER_MODAL_PRESETS[id]) {
    fillAlterForm(ALTER_MODAL_PRESETS[id], false);
    toast(`已载入「${ALTER_MODAL_PRESETS[id].name}」，点右下角保存即绑定到本书`);
  }
});

$('#alBtnGoCorpus')?.addEventListener('click', () => {
  $('#alterModal')?.classList.add('hidden');
  showView('corpus');
  setTimeout(() => {
    const sel = $('#cpTargetBook');
    if (sel && CUR?.slug) sel.value = CUR.slug;
  }, 100);
});

$('#alExtractFile')?.addEventListener('change', async (e) => {
  const f = e.target.files?.[0];
  if (!f) return;
  const txt = await f.text();
  $('#alExtractSample').value = txt.slice(0, 6000);
  if (!$('#alExtractTitle').value) $('#alExtractTitle').value = f.name.replace(/\.(txt|md)$/i, '');
});

$('#alBtnExtract')?.addEventListener('click', async () => {
  const sampleText = ($('#alExtractSample')?.value || '').trim();
  const sourceTitle = ($('#alExtractTitle')?.value || '').trim();
  if (sampleText.length < 150) return toast('请先粘贴或选择至少 150 字的小说正文样本');
  const btn = $('#alBtnExtract');
  const st = $('#alExtractStatus');
  btn.disabled = true;
  if (st) st.textContent = '⏳ AI 正在深度拆解样书的灵魂(Soul)、大脑(Brain)与躯体(Body)…';
  try {
    const r = await api('/api/alter/extract', 'POST', {
      book: CUR?.slug || '',
      sampleText,
      sourceTitle,
      bindToBook: false,
    });
    ALTER_MODAL_PRESETS = r.presets || ALTER_MODAL_PRESETS;
    if (r.alter) {
      fillAlterForm(r.alter, false);
      if (st) st.textContent = `✅ 已成功提炼分身【${r.alter.name}】并填入下方表单！确认无误后点右下角保存即可。`;
    }
  } catch (e) {
    if (st) st.textContent = '❌ 提炼失败：' + e.message;
  } finally {
    btn.disabled = false;
  }
});

$('#alBtnAddRule')?.addEventListener('click', async () => {
  if (!CUR) return;
  const inp = $('#alNewRule');
  const rule = (inp?.value || '').trim();
  if (!rule) return toast('请输入要沉淀给分身的实战经验');
  try {
    const r = await api('/api/book/alter', 'POST', { book: CUR.slug, action: 'add_rule', rule });
    inp.value = '';
    if (r.alter) fillAlterForm(r.alter, true);
    toast('✅ 已沉淀进分身实战经验并同步至写作规范');
  } catch (e) { toast(e.message); }
});

$('#alBtnClear')?.addEventListener('click', async () => {
  if (!CUR) return;
  if (!confirm(`确定解绑《${CUR.title}》的写作分身吗？`)) return;
  try {
    await api('/api/book/alter', 'POST', { book: CUR.slug, action: 'clear' });
    toast('已解绑本书写作分身');
    $('#alterModal')?.classList.add('hidden');
  } catch (e) { toast(e.message); }
});

$('#alSave')?.addEventListener('click', async () => {
  if (!CUR) return;
  const name = ($('#alName')?.value || '').trim();
  if (!name) return toast('请填写分身名称');
  const alter = {
    id: $('#alPresetSelect')?.value || 'custom_alter',
    name,
    soul: {
      coreValues: ($('#alSoulValues')?.value || '').trim(),
      emotionalTone: ($('#alSoulTone')?.value || '').trim(),
      themes: ($('#alThemes')?.value || '').split(/[、，,]/).map(s => s.trim()).filter(Boolean),
    },
    brain: {
      structurePreference: ($('#alBrainStruct')?.value || '').trim(),
      conflictPattern: ($('#alBrainConflict')?.value || '').trim(),
      satisfactionDesign: ($('#alBrainPayoff')?.value || '').trim(),
    },
    body: {
      proseStyle: ($('#alBodyProse')?.value || '').trim(),
      dialogueHabit: ($('#alBodyDialogue')?.value || '').trim(),
      descriptionPreference: ($('#alBodyDesc')?.value || '').trim(),
    },
  };
  try {
    const r = await api('/api/book/alter', 'POST', {
      book: CUR.slug,
      alter,
      saveGlobal: !!$('#alSaveGlobal')?.checked,
    });
    toast(`🎭 已为《${CUR.title}》绑定写作分身【${r.alter?.name}】并更新 AGENTS.md 写作规范！`);
    $('#alterModal')?.classList.add('hidden');
  } catch (e) {
    $('#alErr').textContent = e.message;
  }
});

// —— 防吃书工作台（改旧章下游冲突扫描 & 百万字时序前文检索）——
let _cgLastFixPrompt = '';
function openContinuityGuardModal() {
  const b = currentBook();
  if (!b) return toast('请先选择一本书');
  $('#cgBookTitle').textContent = b.title || b.slug;
  $('#cgErr').textContent = '';
  $('#continuityGuardModal').classList.remove('hidden');
}
$('#btnContinuityGuard')?.addEventListener('click', openContinuityGuardModal);
$('#cgClose')?.addEventListener('click', () => $('#continuityGuardModal').classList.add('hidden'));
$('#cgTabImpact')?.addEventListener('click', () => {
  $('#cgTabImpact').classList.add('primary');
  $('#cgTabSearch').classList.remove('primary');
  $('#cgPaneImpact').classList.remove('hidden');
  $('#cgPaneSearch').classList.add('hidden');
});
$('#cgTabSearch')?.addEventListener('click', () => {
  $('#cgTabSearch').classList.add('primary');
  $('#cgTabImpact').classList.remove('primary');
  $('#cgPaneSearch').classList.remove('hidden');
  $('#cgPaneImpact').classList.add('hidden');
});
$('#cgRunImpact')?.addEventListener('click', async () => {
  const b = currentBook(); if (!b) return;
  const ch = Number($('#cgImpactCh').value || 0);
  if (!ch) { $('#cgErr').textContent = '请填写要扫描的章号'; return; }
  $('#cgErr').textContent = '';
  $('#cgImpactOut').textContent = '正在对比旧基线并扫描下游章节、大纲、台账与伏笔账本…';
  $('#cgCopyFixPrompt').style.display = 'none';
  try {
    const r = await api('/api/book/impact-scan', {
      book: b.id,
      chapterNum: ch,
      window: Number($('#cgImpactWin').value || 15),
      saveReport: !!$('#cgImpactSave').checked,
      withPrompt: true,
    });
    $('#cgImpactOut').textContent = r.markdownReport || JSON.stringify(r, null, 2);
    _cgLastFixPrompt = r.fixPrompt || '';
    if (_cgLastFixPrompt) $('#cgCopyFixPrompt').style.display = '';
    toast(`扫描完成：高危 ${r.summary?.high || 0} / 中危 ${r.summary?.medium || 0}`);
  } catch (e) {
    $('#cgErr').textContent = e.message;
    $('#cgImpactOut').textContent = '扫描失败：' + e.message;
  }
});
$('#cgCopyFixPrompt')?.addEventListener('click', async () => {
  if (!_cgLastFixPrompt) return;
  try { await navigator.clipboard.writeText(_cgLastFixPrompt); toast('已复制最小改稿审校指令'); }
  catch { toast('复制失败，请手动选中'); }
});
$('#cgRunSearch')?.addEventListener('click', async () => {
  const b = currentBook(); if (!b) return;
  const q = ($('#cgSearchQ').value || '').trim();
  if (!q) { $('#cgErr').textContent = '请输入检索关键词'; return; }
  $('#cgErr').textContent = '';
  $('#cgSearchOut').textContent = '正在检索本地时序索引…';
  try {
    const beforeVal = ($('#cgSearchBefore').value || '').trim();
    const r = await api('/api/book/temporal-search', {
      book: b.id,
      query: q,
      beforeChapter: beforeVal ? Number(beforeVal) : null,
      topK: 8,
    });
    if (!r.hits || !r.hits.length) {
      $('#cgSearchOut').textContent = `未命中相关历史片段（已索引 ${r.indexedChapters || 0} 章，耗时 ${r.elapsedMs || 0}ms）。`;
      return;
    }
    const lines = [`已索引 ${r.indexedChapters} 章｜截断 < ${r.beforeChapter ?? '全书'}｜耗时 ${r.elapsedMs}ms\n`];
    for (const h of r.hits) {
      lines.push(`【第 ${String(h.num).padStart(3, '0')} 章《${h.title}》】score=${h.score}（命中：${(h.matchedTerms || []).join('、')}）\n${h.excerpt}\n`);
    }
    $('#cgSearchOut').textContent = lines.join('\n');
  } catch (e) {
    $('#cgErr').textContent = e.message;
  }
});
