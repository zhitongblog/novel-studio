// 发布到起点（阅文作家专区 write.qq.com）。
//
// 与番茄那条线的关系：复用同一个 UnzooClient（同一套 profile / 标签页 / 反检测），
// 但起点的后台结构、审核机制、风控节奏完全不同，所以独立维护本模块。
//
// 2026-12-01 实地联调验证后的完整后台结构与规则（全部在真实 write.qq.com 后台核实）：
//   ① 作品列表   https://write.qq.com/portal/dashboard/books
//                书卡 .g-prodution-item，链接含 CBID：/CBID/(\d+)
//   ② 章节编辑页 https://write.qq.com/portal/booknovels/chaptertmp/CBID/{cbid}?entry=publish
//                同源只读 JSON 接口（比扒 DOM 更准，且 0 章新书不误报）：
//                - /ccauthorweb/Chapter/getVolumeChapters/CBID/{cbid}?showVolumeNumber=-1 → 已发布（status="2"）
//                - /ccauthorweb/Chapter/getDraftChapters/CBID/{cbid} → 草稿箱（status="1"）+ 已定时（status="5", 带 publishtime）
//   ③ 编辑与保存 标题 #inputTitle（React 受控组件，需 native setter + input/change）；
//                正文 TinyMCE 同源 API window.tinymce.editors[0].setContent(html) + fire('input'/'change') + save()；
//                一律先点【保存】落地草稿，拿到 ccid 再决定是否发布/定时，避免失败丢稿。
//   ④ 发布弹窗   点右上角【发布】并不会直接发出，而是先弹 .modal-send-confrim（首章前可能先弹《阅文集团作家创作须知》）：
//                - 立即发布：不勾 #sendTimimg，点 .btn-send-sure
//                - 定时发布：勾选 #sendTimimg → 通过 LuLu UI 原生浮层点选日期（a.ui-date-item[data-date="YYYY-MM-DD"]）
//                  与时分（a[data-type="hour"] / a[data-type="minute"]，切忌直接改 minute-col 的 value，会变成 [object Object]）
//                  → 点 .btn-send-timing（不是 .btn-send-sure！）
//   ⑤ 新书审核红线：新书在通过首次作品审核前，累计「已发布 + 已定时」满 5 章或 5,000 字时，后台会拦下后续定时/发布：
//                「您已经发布满五个章节或五千字，太勤奋啦，请等待作品审核通过后再继续发布章节」
//                命中时必须立刻体面停手（绝不硬顶重试），并将未排期章安全保留在草稿箱。
//   ⑥ 反风控节奏：多章连发绝不走连续「立即发布」（易触发风控与冷启动挤压），默认走「定时发布」（如每日 2 章 12:00 / 18:00）
//                或「仅存草稿箱」，章间操作加入拟人随机抖动；遇登录跳转/滑块/验证码/频繁提示立即中止。

import { UnzooClient, numToCn } from './fanqie.mjs';

const HOST = 'write.qq.com';
const BOOKS_URL = 'https://write.qq.com/portal/dashboard/books';
const chapterListUrl = (cbid) => `https://write.qq.com/portal/booknovels/chaptertmp/CBID/${cbid}?entry=publish`;
const newChapterUrl = (cbid) => `https://write.qq.com/portal/booknovels/chaptertmp/CBID/${cbid}/addType/1.html`;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const jitterMs = (minMs, maxMs) => Math.round(minMs + Math.random() * Math.max(0, maxMs - minMs));
const humanPause = (minMs, maxMs) => sleep(jitterMs(minMs, maxMs));

// —— 外部停止信号（按 CBID，供 UI「停止发布」按钮优雅中断批量任务）——
const STOP_SET = new Set();
export function stopQidianPublish(cbid) {
  if (!cbid) return false;
  STOP_SET.add(String(cbid));
  return true;
}
export function isQidianStopping(cbid) {
  return !!cbid && STOP_SET.has(String(cbid));
}
export function clearQidianStop(cbid) {
  if (cbid) STOP_SET.delete(String(cbid));
}

// —— 中文数字与章号解析 ——
const CN = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnToNum(s) {
  s = String(s || '');
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  let total = 0, section = 0, num = 0;
  for (const ch of s) {
    if (CN[ch] != null) { num = CN[ch]; continue; }
    if (ch === '十') { section += (num || 1) * 10; num = 0; continue; }
    if (ch === '百') { section += (num || 1) * 100; num = 0; continue; }
    if (ch === '千') { section += (num || 1) * 1000; num = 0; continue; }
  }
  total = section + num;
  return total || NaN;
}

export function chapterNumOf(title) {
  // 字符类必须带「零」：起点上有「第一百零八章」这类写法，漏了会解析成 0 导致重发。
  const m = String(title || '').match(/第\s*([0-9零一二三四五六七八九十百千两]+)\s*章/);
  if (!m) return 0;
  const n = cnToNum(m[1]);
  return Number.isFinite(n) ? n : 0;
}

// 统一成起点习惯的章节标题：「第4章 拿捏污废律…」→「第四章 拿捏污废律…」；不带章号的补上「第X章 」。
export function formatQidianTitle(num, rawTitle) {
  const s = String(rawTitle || '').trim();
  const body = s.replace(/^第\s*[0-9零一二三四五六七八九十百千两]+\s*章[\s:：·\-—]*/, '').trim();
  const n = Number(num) || chapterNumOf(s);
  if (n > 0) {
    const cn = numToCn(n);
    return body ? `第${cn}章 ${body}` : `第${cn}章`;
  }
  return s;
}

// —— 定时发布槽位与排期规划（纯函数，可直接单测）——
const DEFAULT_SLOTS_BY_COUNT = {
  1: ['18:00'],
  2: ['12:00', '18:00'],
  3: ['08:00', '12:30', '20:00'],
  4: ['07:30', '12:30', '18:00', '21:00'],
};

function normalizeHHMM(s) {
  const m = String(s || '').trim().match(/^(\d{1,2})\s*[:：]\s*(\d{1,2})$/);
  if (!m) return '';
  const hh = parseInt(m[1], 10), mm = parseInt(m[2], 10);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return '';
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function hhmmToMin(t) {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + m;
}

function minToHHMM(mins) {
  const clamped = Math.max(0, Math.min(23 * 60 + 55, Math.round(mins)));
  const h = Math.floor(clamped / 60), m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

// 解析每日定时槽位：支持 "12:00,18:00" / "08:00 20:00" / 单个 "18:00"（按 perDay 自动补错峰槽位，确保间隔 >= 120 分钟）。
export function parseQidianSlots(timeStr, perDay = 2) {
  const count = Math.max(1, Math.min(4, parseInt(perDay, 10) || 2));
  const raw = String(timeStr || '').split(/[,，、;；\s]+/).map(normalizeHHMM).filter(Boolean);
  const uniq = [...new Set(raw)].sort((a, b) => hhmmToMin(a) - hhmmToMin(b));
  if (uniq.length >= count) return uniq.slice(0, count);
  if (uniq.length === 0) return DEFAULT_SLOTS_BY_COUNT[count] || DEFAULT_SLOTS_BY_COUNT[2];

  // 用户只给了一个/少量基准时间，但每日发多章 → 按合理错峰补齐（优先黄金时段，间隔至少 3 小时）
  const out = [...uniq];
  const candidates = ['08:00', '12:00', '15:30', '18:00', '20:30', '21:30'];
  for (const c of candidates) {
    if (out.length >= count) break;
    const cm = hhmmToMin(c);
    if (out.every(x => Math.abs(hhmmToMin(x) - cm) >= 150)) out.push(c);
  }
  while (out.length < count) {
    const last = hhmmToMin(out[out.length - 1]);
    const next = last + 180 <= 23 * 60 ? last + 180 : Math.max(6 * 60, hhmmToMin(out[0]) - 180);
    const s = minToHHMM(next);
    if (out.includes(s)) break;
    out.push(s);
    out.sort((a, b) => hhmmToMin(a) - hhmmToMin(b));
  }
  return out.sort((a, b) => hhmmToMin(a) - hhmmToMin(b));
}

function fmtYMD(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function parseLocalDateTime(str) {
  if (!str) return null;
  const m = String(str).trim().match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s]+(\d{2}):(\d{2})(?::(\d{2}))?)?/);
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0), Number(m[6] || 0));
}

// 为待发布章节生成严格递增、绝不重叠、绝不早于当前时间 + 15 分钟的起点定时排期。
export function planQidianSchedule(chapters, {
  startDate = '',
  timeStr = '',
  chaptersPerDay = 2,
  latestScheduleAt = '',
  now = new Date(),
  minLeadMinutes = 15,
} = {}) {
  const list = Array.isArray(chapters) ? chapters : [];
  if (!list.length) return [];
  const slots = parseQidianSlots(timeStr, chaptersPerDay);

  // 下限时间：不早于 now + minLeadMinutes，也不早于起点线上已有最晚定时时间 + 30 分钟
  const minByNow = new Date(now.getTime() + minLeadMinutes * 60 * 1000);
  const latestDt = parseLocalDateTime(latestScheduleAt);
  const minByOnline = latestDt ? new Date(latestDt.getTime() + 30 * 60 * 1000) : null;
  let floorTime = minByNow;
  if (minByOnline && minByOnline.getTime() > floorTime.getTime()) floorTime = minByOnline;

  let curDay = new Date(floorTime.getFullYear(), floorTime.getMonth(), floorTime.getDate());
  if (startDate) {
    const manual = parseLocalDateTime(startDate);
    if (manual) {
      const mDay = new Date(manual.getFullYear(), manual.getMonth(), manual.getDate());
      if (mDay.getTime() > curDay.getTime()) curDay = mDay;
    }
  }

  const plan = [];
  let slotIdx = 0;
  for (const ch of list) {
    // 找下一个 >= floorTime 的 (curDay, slots[slotIdx])
    let chosen = null;
    for (let guard = 0; guard < 1000; guard++) {
      const hhmm = slots[slotIdx];
      const [hh, mm] = hhmm.split(':').map(Number);
      const dt = new Date(curDay.getFullYear(), curDay.getMonth(), curDay.getDate(), hh, mm, 0);
      slotIdx++;
      if (slotIdx >= slots.length) {
        slotIdx = 0;
        curDay = new Date(curDay.getFullYear(), curDay.getMonth(), curDay.getDate() + 1);
      }
      if (dt.getTime() >= floorTime.getTime()) {
        chosen = { date: fmtYMD(dt), time: hhmm, at: `${fmtYMD(dt)} ${hhmm}` };
        // 下一章至少晚于当前章 1 分钟（正常都会落到下一个槽位）
        floorTime = new Date(dt.getTime() + 60 * 1000);
        break;
      }
    }
    if (!chosen) throw new Error('无法计算有效的定时发布时间');
    plan.push({
      num: ch.num,
      title: formatQidianTitle(ch.num, ch.title),
      date: chosen.date,
      time: chosen.time,
      at: chosen.at,
    });
  }
  return plan;
}

// —— 浏览器页面等待与安全检查 ——
async function waitFor(client, selector, { timeoutMs = 20000, pollMs = 500 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const ok = await client.evaluate(`!!document.querySelector(${JSON.stringify(selector)})`);
    if (ok) return true;
    await sleep(pollMs);
  }
  return false;
}

async function waitForFn(client, expr, { timeoutMs = 20000, pollMs = 500 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try { if (await client.evaluate(expr)) return true; } catch {}
    await sleep(pollMs);
  }
  return false;
}

// 统一安全闸：检测登录失效、滑块/验证码/风控拦截。命中即立即停止，绝不绕过或硬顶。
async function ensureSafePage(client) {
  const raw = await client.evaluate(`(function(){
    var url = location.href || '';
    var txt = (document.body && document.body.innerText || '').slice(0, 1200);
    var hasCaptcha = !!(document.querySelector('#tcaptcha_iframe, iframe[src*="captcha"], iframe[src*="turing"], .geetest_panel, [class*="captcha"]'));
    return JSON.stringify({ url: url, txt: txt, hasCaptcha: hasCaptcha });
  })()`);
  let info = {};
  try { info = JSON.parse(String(raw || '{}')); } catch {}
  const url = String(info.url || '');
  if (/passport|login|\/login/i.test(url)) {
    throw new Error('起点作家专区未登录（页面跳到了登录页）。请先在该 Unzoo 账号窗口手动登录 write.qq.com 后重试。');
  }
  if (info.hasCaptcha || /请完成安全验证|滑动验证|人机验证|操作过于频繁/.test(String(info.txt || ''))) {
    throw new Error('检测到起点安全验证/滑块或频率提示，已立即中止（请先在浏览器中人工处理，切勿连续重试）。');
  }
}

// 如果当前不在该书的编辑页（chaptertmp/CBID/{cbid}），才导航过去，减少不必要的页面跳转。
async function ensureOnBookEditor(client, cbid, log) {
  const url = String(await client.evaluate('location.href') || '');
  const wantPrefix = `/chaptertmp/CBID/${cbid}`;
  if (!url.includes(HOST) || !url.includes(wantPrefix)) {
    log?.(`打开起点章节管理页（CBID ${cbid}）…`, 'act');
    await client.navigate(chapterListUrl(cbid));
    await humanPause(2500, 3800);
  }
  await ensureSafePage(client);
  const ready = await waitFor(client, '.ne-sidebar, #inputTitle', { timeoutMs: 25000 });
  if (!ready) throw new Error('起点章节编辑页未加载就绪（请确认网络与 CBID 是否正确）');
}

// 在同源页面内拉取起点官方章节接口（使用 window.__qdApiTmp 同步读回，避开 browser_evaluate 不自动 await Promise 的问题）。
async function fetchQidianChapterApis(client, cbid) {
  const key = '__qdApi_' + Date.now() + '_' + Math.floor(Math.random() * 10000);
  await client.evaluate(`(function(){
    window[${JSON.stringify(key)}] = { done: false };
    var t = Date.now();
    Promise.all([
      fetch('/ccauthorweb/Chapter/getVolumeChapters/CBID/' + ${JSON.stringify(String(cbid))} + '?showVolumeNumber=-1&t=' + t).then(function(r){ return r.json(); }),
      fetch('/ccauthorweb/Chapter/getDraftChapters/CBID/' + ${JSON.stringify(String(cbid))} + '?t=' + t).then(function(r){ return r.json(); })
    ]).then(function(arr){
      window[${JSON.stringify(key)}] = { done: true, vols: arr[0], drafts: arr[1] };
    }).catch(function(err){
      window[${JSON.stringify(key)}] = { done: true, error: String(err && err.message || err) };
    });
    return 1;
  })()`);

  const ok = await waitForFn(client, `!!(window[${JSON.stringify(key)}] && window[${JSON.stringify(key)}].done)`, { timeoutMs: 15000, pollMs: 300 });
  if (!ok) throw new Error('读取起点章节接口超时');
  const raw = await client.evaluate(`(function(){ var v = window[${JSON.stringify(key)}]; delete window[${JSON.stringify(key)}]; return JSON.stringify(v); })()`);
  let data = {};
  try { data = JSON.parse(String(raw || '{}')); } catch {}
  if (data.error) throw new Error('起点章节接口报错：' + data.error);
  return data;
}

// ── 只读①：列出该账号下的起点作品 ────────────────────────────────────
// 返回 [{ id, cbid, title, status, group, latestChapter, latestNum, updatedAt }]
export async function getQidianBooks({ profilePath, onLog } = {}) {
  const log = (msg, level = 'info') => { try { onLog && onLog({ level, msg }); } catch {} };
  const client = new UnzooClient(profilePath || null, onLog || null, HOST, '起点作家专区', BOOKS_URL);
  log('打开起点作品管理…', 'act');
  await client.navigate(BOOKS_URL);
  await humanPause(2200, 3200);
  await ensureSafePage(client);
  if (!(await waitFor(client, '.g-prodution-item', { timeoutMs: 20000 }))) {
    return { ok: false, error: '没读到起点作品列表（可能未登录、页面结构变化或账号下还没有作品）', books: [] };
  }
  const raw = await client.evaluate(`(function(){
    var out = [];
    document.querySelectorAll('.g-prodution-item').forEach(function(el){
      var txt = (el.textContent||'').replace(/\\s+/g,' ').trim();
      var a = el.querySelector('a[href*="CBID/"]');
      var m = a && a.href.match(/CBID\\/(\\d+)/);
      out.push({ cbid: m ? m[1] : '', text: txt });
    });
    return JSON.stringify(out);
  })()`);
  let items = [];
  try { items = JSON.parse(String(raw || '[]')); } catch {}
  const books = items.filter(x => x.cbid).map(x => {
    const t = x.text;
    const group = (t.match(/第[一-龥]+编辑组/) || [''])[0];
    const status = (t.match(/连载中|已完本|锁定\/屏蔽|读者不可见|审核中|已上架|太监|新书/) || [''])[0];
    const latestChapter = (t.match(/第\s*[0-9零一二三四五六七八九十百千两]+\s*章[^0-9]{0,30}/) || [''])[0].trim();
    const updatedAt = (t.match(/\d{4}-\d{2}-\d{2}\s*\d{2}:\d{2}/) || [''])[0];
    let title = t;
    if (group) title = title.split(group).pop();
    if (status) title = title.split(status).pop();
    if (latestChapter) title = title.split(latestChapter)[0];
    // 新书还没最新章时，去掉尾部操作文案
    title = title.replace(/(?:0\s*字|收藏|推荐|写新章|章节管理|作品设置|新建章节).*$/, '').trim();
    return {
      id: x.cbid,
      cbid: x.cbid,
      title,
      status,
      group,
      latestChapter,
      latestNum: chapterNumOf(latestChapter),
      updatedAt,
    };
  });
  log(`读到起点作品 ${books.length} 本：${books.map(b => `${b.title}(${b.status || '新书'})`).join('、')}`);
  return { ok: true, books };
}

// ── 只读②：精确读取某本书在起点的全部状态（已发布 / 已定时 / 草稿箱）────────
export async function getQidianBookState({ profilePath, cbid, client: extClient, onLog } = {}) {
  const log = (msg, level = 'info') => { try { onLog && onLog({ level, msg }); } catch {} };
  if (!cbid) throw new Error('缺少起点 CBID');
  const client = extClient || new UnzooClient(profilePath || null, onLog || null, HOST, '起点作家专区', BOOKS_URL);
  await ensureOnBookEditor(client, cbid, log);
  // 若上一次中断遗留了未关闭的发布弹窗，先清理掉，避免遮挡后续点击
  await client.evaluate(`(function(){ var c = document.querySelector('.modal-send-confrim .btn-send-cancel'); if (c && c.getBoundingClientRect().width > 0) c.click(); return 1; })()`);
  const apiData = await fetchQidianChapterApis(client, cbid);

  const vols = apiData?.vols?.result?.volumes || [];
  const published = [];
  for (const v of vols) {
    // 跳过「作品相关」（volumetype === "0"）
    if (String(v.volumetype) === '0') continue;
    for (const c of (v.chapters || [])) {
      const title = String(c.chaptertitle || '').trim();
      published.push({
        num: chapterNumOf(title),
        title,
        ccid: String(c.ccid || c.CCID || ''),
        words: Number(c.actualwords || c.originalwords || 0) || 0,
        status: String(c.status || '2'),
        publishtime: c.publishtime || '',
        volumeName: v.volumename || '',
      });
    }
  }

  const rawDrafts = apiData?.drafts?.result?.chapters || [];
  const scheduled = [];
  const drafts = [];
  for (const c of rawDrafts) {
    const title = String(c.chaptertitle || '').trim();
    const item = {
      num: chapterNumOf(title),
      title,
      ccid: String(c.ccid || c.CCID || ''),
      words: Number(c.actualwords || c.originalwords || 0) || 0,
      status: String(c.status || '1'),
      publishtime: c.publishtime || '',
    };
    if (item.status === '5' || item.publishtime) scheduled.push(item);
    else drafts.push(item);
  }

  published.sort((a, b) => a.num - b.num);
  scheduled.sort((a, b) => (a.num - b.num) || String(a.publishtime).localeCompare(String(b.publishtime)));
  drafts.sort((a, b) => a.num - b.num);

  const maxPublished = published.length ? Math.max(...published.map(x => x.num).filter(n => n > 0), 0) : 0;
  const maxScheduled = scheduled.length ? Math.max(...scheduled.map(x => x.num).filter(n => n > 0), 0) : 0;
  const maxChapter = Math.max(maxPublished, maxScheduled);

  const allTimes = [...published, ...scheduled].map(x => x.publishtime).filter(Boolean).sort();
  const latestScheduleAt = allTimes.length ? allTimes[allTimes.length - 1] : '';
  const totalSubmittedWords = [...published, ...scheduled].reduce((s, x) => s + (x.words || 0), 0);
  const titles = [...published, ...scheduled].map(x => x.title);

  log(
    `起点状态：已发布 ${published.length} 章（至第${maxPublished}章）` +
    `，已定时 ${scheduled.length} 章${scheduled.length ? `（最晚 ${scheduled[scheduled.length - 1].publishtime.slice(0, 16)}）` : ''}` +
    `，草稿箱 ${drafts.length} 章`
  );

  return {
    ok: true,
    cbid: String(cbid),
    published,
    scheduled,
    drafts,
    maxPublished,
    maxScheduled,
    maxChapter,
    count: titles.length,
    titles,
    latestScheduleAt,
    totalSubmittedWords,
  };
}

// 兼容旧调用方（publish.mjs / previewQidianPublish）
export async function getQidianMaxChapter(opts = {}) {
  try {
    return await getQidianBookState(opts);
  } catch (e) {
    return { ok: false, error: e?.message || String(e), maxChapter: 0, count: 0, titles: [] };
  }
}

// 写标题：React 受控组件需要用原生 setter + input/change 事件，避免提交空标题。
async function writeTitle(client, title, log) {
  const readBack = () => client.evaluate(`(document.querySelector('#inputTitle')||{}).value || ''`);
  await client.evaluate(`(function(){
    var i = document.querySelector('#inputTitle');
    if (!i) return 0;
    var setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
    setter.call(i, ${JSON.stringify(title)});
    i.dispatchEvent(new Event('input', { bubbles: true }));
    i.dispatchEvent(new Event('change', { bubbles: true }));
    return 1;
  })()`);
  await humanPause(450, 750);
  if (String(await readBack()) === title) return 'injected';

  // 兜底：尝试真实键盘输入
  log('原生 setter 未生效，改试真实键盘写入标题', 'warn');
  await client.trustedType('#inputTitle', title);
  await humanPause(500, 800);
  if (String(await readBack()) !== title) throw new Error('起点标题写入失败');
  return 'typed';
}

// 写入正文到 TinyMCE 并读回字数核验
async function writeBody(client, paras, expectedChars, log) {
  const html = paras.map(p => '<p>' + p
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') + '</p>').join('');
  await client.evaluate(`(function(){
    var ed = window.tinymce && window.tinymce.editors && window.tinymce.editors[0];
    if (!ed) return 0;
    ed.setContent(${JSON.stringify(html)});
    ed.fire('input');
    ed.fire('change');
    if (ed.save) ed.save();
    if (ed.undoManager) ed.undoManager.add();
    return 1;
  })()`);
  await humanPause(900, 1400);

  const checkRaw = await client.evaluate(`(function(){
    var ed = window.tinymce && window.tinymce.editors && window.tinymce.editors[0];
    var text = (ed && ed.getContent({format:'text'}) || '');
    return JSON.stringify({
      title: (document.querySelector('#inputTitle')||{}).value || '',
      chars: (text.match(/[\\u4e00-\\u9fff]/g)||[]).length,
      paras: ((ed && ed.getContent() || '').match(/<\\/p>/g)||[]).length
    });
  })()`);
  let check = {};
  try { check = JSON.parse(String(checkRaw || '{}')); } catch {}
  log(`读回核验：标题「${check.title}」/ ${check.chars} 汉字 / ${check.paras} 段`);
  if (!(check.chars >= expectedChars * 0.95)) {
    throw new Error(`正文写入不完整：本地 ${expectedChars} 字，页面仅 ${check.chars} 字`);
  }
  return check;
}

// 读取页面上当前可见的起点轻提示（.ui-lightip / .ui-tips）
async function readVisibleToasts(client) {
  const raw = await client.evaluate(`(function(){
    var arr = Array.from(document.querySelectorAll('.ui-lightip, .ui-tips, .ui-toast, [class*="lightip"]'))
      .filter(function(el){ return el.getBoundingClientRect().width > 0; })
      .map(function(el){ return (el.textContent||'').replace(/\\s+/g,' ').trim(); })
      .filter(Boolean);
    return JSON.stringify(arr.slice(0, 6));
  })()`);
  try { return JSON.parse(String(raw || '[]')); } catch { return []; }
}

// 在 .modal-send-confrim 内使用 LuLu UI 原生浮层点选定时日期与时间（严禁直接赋值 minute-col）
async function pickQidianScheduleDateTime(client, scheduleDate, scheduleTime, log) {
  // 1) 勾选「定时发布」复选框 #sendTimimg
  const cbOk = await client.evaluate(`(function(){
    var cb = document.querySelector('.modal-send-confrim #sendTimimg') || document.querySelector('#sendTimimg');
    if (!cb) return 'NO_CB';
    if (!cb.checked) cb.click();
    return cb.checked ? 'OK' : 'UNCHECKED';
  })()`);
  if (cbOk !== 'OK') throw new Error(`勾选起点「定时发布」失败：${cbOk}`);
  await humanPause(400, 700);

  // 2) 选择日期（如果目标日期与当前日期不同，走 LuLu UI 日历浮层 a.ui-date-item[data-date="YYYY-MM-DD"]）
  if (scheduleDate) {
    const curDate = String(await client.evaluate(`(document.querySelector('.choose-date-time input[type="date"]')||{}).value || ''`) || '');
    if (curDate !== scheduleDate) {
      await client.evaluate(`(function(){
        var d = document.querySelector('.choose-date-time input[type="date"]');
        if (d) d.click();
        return !!d;
      })()`);
      await humanPause(350, 550);

      let pickedDate = false;
      for (let step = 0; step < 12; step++) {
        const st = await client.evaluate(`(function(){
          var d = document.querySelector('.choose-date-time input[type="date"]');
          var pop = d ? document.getElementById(d.getAttribute('data-target')) : null;
          if (!pop) return 'NO_POP';
          var cell = pop.querySelector('a.ui-date-item[data-date="' + ${JSON.stringify(scheduleDate)} + '"]');
          if (cell) { cell.click(); return 'PICKED'; }
          var curYM = (pop.querySelector('.ui-date-switch')||{}).textContent || '';
          var wantYM = ${JSON.stringify(scheduleDate.slice(0, 7))};
          var btn = wantYM < curYM ? pop.querySelector('a.ui-date-prev') : pop.querySelector('a.ui-date-next');
          if (!btn) return 'NO_NAV:' + curYM;
          btn.click();
          return 'NEXT:' + curYM;
        })()`);
        if (st === 'PICKED') { pickedDate = true; break; }
        if (!String(st).startsWith('NEXT:')) throw new Error(`起点日历选择 ${scheduleDate} 失败：${st}`);
        await humanPause(250, 400);
      }
      if (!pickedDate) throw new Error(`起点日历翻月后仍未找到 ${scheduleDate}`);
      await humanPause(300, 500);
      const afterDate = String(await client.evaluate(`(document.querySelector('.choose-date-time input[type="date"]')||{}).value || ''`) || '');
      if (afterDate !== scheduleDate) throw new Error(`起点日期核验不一致：期望 ${scheduleDate}，实际 ${afterDate}`);
    }
  }

  // 3) 选择时分（LuLu UI 浮层 a[data-type="hour"] + a[data-type="minute"]）
  const [hh, mm] = String(scheduleTime || '18:00').split(':');
  const tRes = await client.evaluate(`(function(){
    var timeIn = document.querySelector('.modal-send-confrim input[type="minute-col"]') || document.querySelector('input[type="minute-col"]');
    if (!timeIn) return JSON.stringify({ err: 'NO_TIME_INPUT' });
    timeIn.click();
    var pop = document.getElementById(timeIn.getAttribute('data-target'));
    if (!pop) return JSON.stringify({ err: 'NO_TIME_POP' });
    var h = Array.from(pop.querySelectorAll('a[data-type="hour"]')).find(function(x){ return x.textContent.trim() === ${JSON.stringify(hh)}; });
    var m = Array.from(pop.querySelectorAll('a[data-type="minute"]')).find(function(x){ return x.textContent.trim() === ${JSON.stringify(mm)}; });
    if (!h || !m) return JSON.stringify({ err: 'TIME_OPTION_MISSING', h: !!h, m: !!m });
    h.click();
    m.click();
    var modal = document.querySelector('.modal-send-confrim');
    if (modal) modal.click();
    return JSON.stringify({
      ok: true,
      dateVal: (document.querySelector('.choose-date-time input[type="date"]')||{}).value || '',
      timeVal: timeIn.value || ''
    });
  })()`);
  let tr = {};
  try { tr = JSON.parse(String(tRes || '{}')); } catch {}
  if (!tr.ok) throw new Error(`起点时间选择失败：${tr.err || tRes}`);
  if (tr.timeVal !== `${hh}:${mm}`) {
    throw new Error(`起点时间核验不一致：期望 ${hh}:${mm}，实际 ${tr.timeVal}`);
  }
  log(`已设定起点定时时间：${tr.dateVal} ${tr.timeVal}`);
  return tr;
}

// ── 写①：单章写入起点（支持 draft 存草稿 / schedule 定时发布 / publish 立即发布）────
// 纪律：
//   1. 一律先点【保存】落草稿拿 ccid，再执行定时或发布，杜绝失败丢稿；
//   2. 若草稿箱里已有同一章（传 existingDraftCcid），直接打开复用，不产生重复草稿；
//   3. 提交后查回起点官方 API（getDraftChapters / getVolumeChapters）确认真实落库状态；
//   4. 遇到新书 5,000 字审核上限或安全验证，立即体面返回，绝不强行重试。
export async function publishChapterToQidian({
  profilePath,
  cbid,
  title,
  content,
  mode = 'draft',           // 'draft' | 'schedule' | 'publish'
  scheduleDate = '',        // 'YYYY-MM-DD'（mode='schedule' 必填）
  scheduleTime = '',        // 'HH:mm'（mode='schedule' 必填）
  existingDraftCcid = '',   // 可选：复用草稿箱里已有的该章 ccid
  confirm = false,
  client: extClient = null,
  onLog,
} = {}) {
  const log = (msg, level = 'info') => { try { onLog && onLog({ level, msg }); } catch {} };
  if (!cbid) throw new Error('缺少起点 CBID');
  if (!title) throw new Error('缺少章节标题');
  const body = String(content || '').trim();
  if (!body) throw new Error('正文是空的');
  if ((mode === 'publish' || mode === 'schedule') && !confirm) {
    throw new Error('发布/定时发布需要显式传 confirm:true');
  }
  if (mode === 'schedule' && (!/^\d{4}-\d{2}-\d{2}$/.test(scheduleDate) || !/^\d{2}:\d{2}$/.test(scheduleTime))) {
    throw new Error(`定时发布缺少合法日期或时间（收到 date=${scheduleDate} time=${scheduleTime}）`);
  }

  const paras = body.split(/\n\s*\n|\n/).map(s => s.trim()).filter(Boolean);
  const chars = (body.match(/[一-鿿]/g) || []).length;
  const modeLabel = mode === 'schedule' ? `定时发布(${scheduleDate} ${scheduleTime})` : (mode === 'publish' ? '立即发布' : '存草稿');
  log(`准备写入「${title}」（${paras.length} 段 / ${chars} 汉字，模式：${modeLabel}）`, 'act');

  const client = extClient || new UnzooClient(profilePath || null, onLog || null, HOST, '起点作家专区', BOOKS_URL);
  await ensureOnBookEditor(client, cbid, log);
  // 若上一次中断遗留了未关闭的发布弹窗，先清理掉，避免遮挡后续点击
  await client.evaluate(`(function(){ var c = document.querySelector('.modal-send-confrim .btn-send-cancel'); if (c && c.getBoundingClientRect().width > 0) c.click(); return 1; })()`);

  // 1) 打开已有草稿，或点击「新建章节」进入空白编辑态
  let ccid = String(existingDraftCcid || '');
  if (ccid) {
    log(`复用草稿箱已有章节（ccid=${ccid}）…`, 'info');
    const opened = await client.evaluate(`(function(){
      var a = document.querySelector('a[href="#ccid=' + ${JSON.stringify(ccid)} + '"]');
      if (a) { a.click(); return true; }
      return false;
    })()`);
    if (!opened) {
      await client.navigate(`${chapterListUrl(cbid)}#ccid=${ccid}`);
    }
    await humanPause(1500, 2200);
  } else {
    const clickedNew = await client.evaluate(`(function(){
      var a = document.querySelector('a.ne-st-item[href="#ccid=new"]');
      if (a) { a.click(); return true; }
      return false;
    })()`);
    if (!clickedNew) {
      await client.navigate(newChapterUrl(cbid));
    }
    await humanPause(2000, 3200);
  }

  await ensureSafePage(client);
  if (!(await waitFor(client, '#inputTitle', { timeoutMs: 25000 }))) {
    throw new Error('章节编辑框 #inputTitle 未出现');
  }
  const mceReady = await waitForFn(client,
    `(typeof window.tinymce !== 'undefined' && window.tinymce.editors && window.tinymce.editors.length > 0)`,
    { timeoutMs: 25000 });
  if (!mceReady) throw new Error('TinyMCE 编辑器未初始化就绪');

  // 2) 写入标题与正文并核验
  await writeTitle(client, title, log);
  await humanPause(500, 900);
  const check = await writeBody(client, paras, chars, log);
  if (check.title !== title) {
    throw new Error(`标题核验不一致：期望「${title}」实际「${check.title}」`);
  }

  // 3) 无论哪种模式，一律先点【保存】安全落地到草稿箱
  log('先点【保存】落草稿箱…', 'act');
  const saveRes = await client.evaluate(`(function(){
    var btn = Array.from(document.querySelectorAll('.ne-header button.ui-button, button.ui-button'))
      .find(function(x){ return (x.textContent||'').trim() === '保存' && x.getBoundingClientRect().width > 0; });
    if (!btn) return 'notfound';
    if (btn.disabled) return 'disabled';
    btn.click();
    return 'ok';
  })()`);
  if (saveRes !== 'ok') throw new Error(`【保存】按钮不可点：${saveRes}`);
  await humanPause(2000, 3000);

  // 抓取保存后的 ccid
  const afterSaveUrl = String(await client.evaluate('location.href') || '');
  const mCcid = afterSaveUrl.match(/[#?&]ccid=(\d+)/);
  if (mCcid) ccid = mCcid[1];
  const saveToasts = await readVisibleToasts(client);

  // 若仅存草稿，到此经接口复核确认即可返回
  if (mode === 'draft') {
    const st = await fetchQidianChapterApis(client, cbid);
    const hit = (st?.drafts?.result?.chapters || []).find(c =>
      (ccid && String(c.ccid || c.CCID) === ccid) || String(c.chaptertitle || '').trim() === title
    );
    const ok = !!hit;
    log(ok ? `✅ 已安全存入起点草稿箱（ccid=${hit.ccid}，${hit.actualwords} 起点字）` : `⚠️ 保存草稿后接口未见该章（toasts=${saveToasts.join(' / ')}）`, ok ? 'info' : 'warn');
    return {
      ok,
      mode: 'draft',
      title,
      ccid: hit ? String(hit.ccid) : ccid,
      chars: check.chars,
      words: hit ? Number(hit.actualwords) : check.chars,
      toast: saveToasts.join('；'),
    };
  }

  // 4) 点击右上角【发布】或【已定时】（已定时章改期复用）打开确认弹窗（若首章弹《阅文集团作家创作须知》，先点同意再点一次）
  const openPublishModal = async () => {
    const r = await client.evaluate(`(function(){
      var btn = Array.from(document.querySelectorAll('.ne-header button.ui-button-primary, button.ui-button-primary'))
        .find(function(x){ return /^(发布|已定时)$/.test((x.textContent||'').trim()) && x.getBoundingClientRect().width > 0; });
      if (!btn) return 'notfound';
      if (btn.disabled) return 'disabled';
      btn.click();
      return 'ok';
    })()`);
    if (r !== 'ok') throw new Error(`【发布/已定时】按钮不可点：${r}`);
    await humanPause(1200, 1800);

    // 检查是否弹了首次发布的《阅文集团作家创作须知》
    const noticeHandled = await client.evaluate(`(function(){
      var body = (document.body.innerText||'');
      if (!/作家创作须知|创作须知/.test(body)) return false;
      var agree = Array.from(document.querySelectorAll('button, a.ui-button')).find(function(b){
        return b.getBoundingClientRect().width > 0 && /^(同意|我已阅读并同意|确认)$/.test((b.textContent||'').trim());
      });
      if (agree) { agree.click(); return true; }
      return false;
    })()`);
    if (noticeHandled) {
      log('已确认起点首次发布《作家创作须知》，重新打开确认框…', 'info');
      await humanPause(1500, 2200);
      await client.evaluate(`(function(){
        var btn = Array.from(document.querySelectorAll('.ne-header button.ui-button-primary, button.ui-button-primary'))
          .find(function(x){ return /^(发布|已定时)$/.test((x.textContent||'').trim()) && x.getBoundingClientRect().width > 0; });
        if (btn) btn.click();
        return !!btn;
      })()`);
      await humanPause(1200, 1800);
    }

    const modalReady = await waitForFn(client,
      `!!(document.querySelector('.modal-send-confrim') && document.querySelector('.modal-send-confrim').getBoundingClientRect().width > 0)`,
      { timeoutMs: 8000, pollMs: 300 });
    if (!modalReady) {
      const ts = await readVisibleToasts(client);
      throw new Error(`发布确认框未弹出${ts.length ? '（提示：' + ts.join('；') + '）' : ''}`);
    }
  };

  await openPublishModal();

  // 5) 分支执行：定时发布 vs 立即发布
  if (mode === 'schedule') {
    await pickQidianScheduleDateTime(client, scheduleDate, scheduleTime, log);
    await humanPause(800, 1300);
    log(`提交起点定时发布（${scheduleDate} ${scheduleTime}）…`, 'act');
    const sub = await client.evaluate(`(function(){
      var btn = Array.from(document.querySelectorAll('.modal-send-confrim .btn-send-timing'))
        .find(function(b){ return b.getBoundingClientRect().width > 0; });
      if (!btn) return 'notfound';
      if (btn.classList.contains('disabled') || btn.disabled) return 'disabled';
      btn.click();
      return 'ok';
    })()`);
    if (sub !== 'ok') throw new Error(`【定时发布】提交按钮异常：${sub}`);
  } else {
    // 立即发布：确保未勾选 #sendTimimg，点击 .btn-send-sure
    log('提交起点立即发布…', 'act');
    const sub = await client.evaluate(`(function(){
      var cb = document.querySelector('.modal-send-confrim #sendTimimg');
      if (cb && cb.checked) cb.click();
      var btn = Array.from(document.querySelectorAll('.modal-send-confrim .btn-send-sure'))
        .find(function(b){ return b.getBoundingClientRect().width > 0; });
      if (!btn) return 'notfound';
      if (btn.classList.contains('disabled') || btn.disabled) return 'disabled';
      btn.click();
      return 'ok';
    })()`);
    if (sub !== 'ok') throw new Error(`【确认发布】提交按钮异常：${sub}`);
  }

  await humanPause(900, 1400);
  // 若章节不足 2000 字，起点会弹出二次确认框「章节少于2000字，确定要发布吗？」，自动点其【发布】按钮放行
  const under2kClicked = await client.evaluate(`(function(){
    var body = (document.body.innerText || '');
    if (!/章节少于\\d+字/.test(body)) return false;
    var backBtn = Array.from(document.querySelectorAll('button, a.ui-button')).find(function(b){
      return b.getBoundingClientRect().width > 0 && (b.textContent || '').trim() === '返回修改';
    });
    if (!backBtn || !backBtn.parentElement) return false;
    var okBtn = Array.from(backBtn.parentElement.querySelectorAll('button, a.ui-button')).find(function(b){
      return b.getBoundingClientRect().width > 0 && (b.textContent || '').trim() === '发布';
    });
    if (okBtn) { okBtn.click(); return true; }
    return false;
  })()`);
  if (under2kClicked) {
    log('已自动确认起点「章节少于2000字」提示框…', 'info');
    await humanPause(1500, 2200);
  }

  await humanPause(1500, 2400);
  await ensureSafePage(client);

  // 6) 读提示 + 调起点官方接口核验真实落库状态
  const toasts = await readVisibleToasts(client);
  const toastStr = toasts.join('；');

  // 命中新书 5,000 字 / 5 章未过审上限 → 关掉弹窗、体面停手（章节已稳妥留在草稿箱）
  if (/五千字|五个章节|等待作品审核通过后再继续/.test(toastStr)) {
    await client.evaluate(`document.querySelector('.modal-send-confrim .btn-send-cancel')?.click(); 1`);
    log(`⏸ 命中起点新书审核上限：${toastStr}。本章已安全保存在草稿箱（ccid=${ccid || '?'}），等作品过审后再排期。`, 'warn');
    return {
      ok: false,
      reviewCapHit: true,
      savedAsDraft: true,
      mode,
      title,
      ccid,
      chars: check.chars,
      toast: toastStr,
    };
  }

  const afterApi = await fetchQidianChapterApis(client, cbid);
  if (mode === 'schedule') {
    const hit = (afterApi?.drafts?.result?.chapters || []).find(c =>
      ((ccid && String(c.ccid || c.CCID) === ccid) || String(c.chaptertitle || '').trim() === title)
      && (String(c.status) === '5' || !!c.publishtime)
    );
    if (hit) {
      log(`✅ 定时发布成功：「${hit.chaptertitle}」→ ${hit.publishtime}`, 'info');
      return {
        ok: true,
        mode: 'schedule',
        title: hit.chaptertitle,
        ccid: String(hit.ccid),
        chars: check.chars,
        words: Number(hit.actualwords || 0),
        publishtime: hit.publishtime,
        toast: toastStr,
      };
    }
    // 没成功定时 → 关掉弹窗，避免下次被遮挡
    await client.evaluate(`document.querySelector('.modal-send-confrim .btn-send-cancel')?.click(); 1`);
    return {
      ok: false,
      savedAsDraft: true,
      mode: 'schedule',
      title,
      ccid,
      chars: check.chars,
      toast: toastStr || '定时发布提交后接口未见排期时间（章节已留在草稿箱）',
    };
  }

  // 立即发布核验
  const pubList = [];
  for (const v of (afterApi?.vols?.result?.volumes || [])) {
    if (String(v.volumetype) === '0') continue;
    for (const c of (v.chapters || [])) pubList.push(c);
  }
  const pubHit = pubList.find(c =>
    (ccid && String(c.ccid || c.CCID) === ccid) || String(c.chaptertitle || '').trim() === title
  );
  if (pubHit) {
    log(`✅ 立即发布成功：「${pubHit.chaptertitle}」（${pubHit.actualwords} 起点字，${pubHit.publishtime}）`, 'info');
    return {
      ok: true,
      mode: 'publish',
      title: pubHit.chaptertitle,
      ccid: String(pubHit.ccid),
      chars: check.chars,
      words: Number(pubHit.actualwords || 0),
      publishtime: pubHit.publishtime,
      toast: toastStr,
    };
  }

  return {
    ok: false,
    savedAsDraft: true,
    mode: 'publish',
    title,
    ccid,
    chars: check.chars,
    toast: toastStr || '发布提交后未在已发布列表中查到该章（可能已存草稿箱或仍在审核）',
  };
}

// ── 只读③：预览起点将发哪些章（不碰线上）──────────────────────────────
export async function previewQidianPublish({ profilePath, cbid, chapters, onLog } = {}) {
  const r = await getQidianMaxChapter({ profilePath, cbid, onLog });
  if (!r.ok) return { ok: false, error: r.error };
  const all = (chapters || []).slice().sort((a, b) => a.num - b.num);
  const pending = all.filter(c => c.num > r.maxChapter);
  return {
    ok: true,
    onlineMax: r.maxChapter,
    maxPublished: r.maxPublished,
    maxScheduled: r.maxScheduled,
    published: r.published,
    scheduled: r.scheduled,
    drafts: r.drafts,
    latestScheduleAt: r.latestScheduleAt,
    totalSubmittedWords: r.totalSubmittedWords,
    localMax: all.length ? all[all.length - 1].num : 0,
    pending: pending.map(c => ({
      num: c.num,
      title: formatQidianTitle(c.num, c.title),
      chars: (String(c.content || '').match(/[一-鿿]/g) || []).length,
    })),
  };
}
