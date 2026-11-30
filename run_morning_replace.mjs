// 每日晨间自动续传替换番茄旧章脚本（跳过已同步 hash 的章节，按单日额度自动推进各书）
import fs from 'node:fs';
import path from 'node:path';
import { getBook } from './src/store.mjs';
import { loadPublishChapters, loadPublishedHashes, savePublishedHashes, bookVolNum } from './src/publish.mjs';
import { publishBook, getFanqieVolumes, UnzooClient } from './src/fanqie.mjs';
import { mcpCall, launchProfile } from './src/unzoo.mjs';

// 全量覆盖队列（含未记基线指纹的旧章一并覆盖）
const FULL_REPLACE_BOOKS = [
  '大宋权相文天祥',
  '重生仙门胖橘猫，可我真不想当妖',
  '甦醒的利维坦',
];

// 增量修订覆盖队列（仅覆盖已有基线指纹且正文发生修改的 rewritten 章节）
const REWRITTEN_ONLY_BOOKS = [
  '病弱守夜人：开局披挂霸王戏袍',
  '诸葛亮：重生三国，皇帝我来当',
  '国术：每日清算，从不讲武德到武圣',
  '39岁被裁，爷爷留的手札成真了',
  '重生岳雷，我替岳飞当权臣',
  '重生三国，我吕布杀出一片天',
  '只手补天陈近南',
  '重生之真武大帝',
  '重生94，我让爸妈替我当首富',
  '重生之拳镇山河：1994',
  '特种兵王韩信，请刘邦退位',
  '外卖仙帝099527',
  '硅基牧场：地球动物园',
  '都市仙尊慕尘',
  '重生之陈家沟首富',
  '重生秦二世胡亥：我不是昏君啊！',
];

const FANQIE_PROFILE_PATH = 'C:\\Users\\lixd2\\AppData\\Local\\Unzoo\\User Data\\Profile_mcp-gemini';

function log(msg) {
  const ts = new Date().toLocaleString('zh-CN', { hour12: false });
  const line = `[${ts}] ${msg}`;
  console.log(line);
  try {
    fs.appendFileSync(path.join(import.meta.dirname, 'morning-replace.log'), line + '\n', 'utf8');
  } catch {}
}

async function ensureFanqieProfileOpen() {
  try {
    const tl = await mcpCall('tab_list', {});
    const tabs = tl?.tabs || (Array.isArray(tl) ? tl : []);
    const hasGemini = tabs.some(t => String(t.profile_path || '').toLowerCase().includes('profile_mcp-gemini'));
    if (hasGemini) {
      log('✅ Profile_mcp-gemini 已处于打开状态');
      return true;
    }
    try {
      await launchProfile(FANQIE_PROFILE_PATH);
      log('✅ 已直接启动 Profile_mcp-gemini');
      return true;
    } catch (e) {
      if (/上限|limit/i.test(String(e.message || e))) {
        const otherProfiles = [...new Set(tabs.map(t => t.profile_id).filter(Boolean))]
          .filter(pid => pid !== 'lixd220' && pid !== 'mcp-gemini');
        for (const pid of otherProfiles) {
          log(`⚠️ 并发环境已满，先关闭辅助环境: ${pid}`);
          await mcpCall('profile_stop', { profile_id: pid }).catch(() => {});
        }
        await new Promise(r => setTimeout(r, 3000));
        await launchProfile(FANQIE_PROFILE_PATH);
        log('✅ 释放槽位后已成功启动 Profile_mcp-gemini');
        return true;
      }
      throw e;
    }
  } catch (e) {
    log(`❌ 启动 Profile_mcp-gemini 失败: ${e.message || e}`);
    return false;
  }
}

function fanqieVolNum(name) {
  const m = String(name).match(/第\s*([0-9一二三四五六七八九十两]+)\s*卷/);
  if (!m) return null;
  const s = m[1].trim();
  if (/^\d+$/.test(s)) return parseInt(s, 10);
  const d = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (s.includes('十')) {
    const [a, b] = s.split('十');
    const tens = a === '' ? 1 : d[a];
    const units = b === '' ? 0 : d[b];
    return tens * 10 + units;
  }
  return d[s] ?? null;
}

let _sharedLockClient = null;

async function checkBookModifyLocked(bookId, profilePath) {
  try {
    if (!_sharedLockClient) {
      _sharedLockClient = new UnzooClient(profilePath || FANQIE_PROFILE_PATH, () => {});
      await _sharedLockClient.ensureTabId();
      await _sharedLockClient.navigate('https://fanqienovel.com/main/writer/book-manage').catch(() => {});
      await _sharedLockClient.sleep(1200);
    }
    const key = '__mr_lockchk_' + Date.now();
    await _sharedLockClient.evaluate(`(function(){
      window[${JSON.stringify(key)}] = null;
      fetch('/api/author/chapter/chapter_list/v1/?book_id=' + ${JSON.stringify(String(bookId))} + '&page_count=5&page_index=0&status=2&sort_type=2&aid=2503', { credentials: 'include' })
        .then(function(r){ return r.json(); })
        .then(function(j){
          var list = (j && j.data && j.data.item_list) || [];
          var reasons = list.map(function(x){ return String(x.cant_modify_reason || '').trim(); }).filter(Boolean);
          window[${JSON.stringify(key)}] = JSON.stringify({ total: list.length, lockedCount: reasons.length, reason: reasons[0] || '' });
        })
        .catch(function(){ window[${JSON.stringify(key)}] = JSON.stringify({ total: 0, lockedCount: 0, reason: '' }); });
    })()`);
    for (let i = 0; i < 20; i++) {
      await _sharedLockClient.sleep(200);
      const raw = await _sharedLockClient.evaluate(`window[${JSON.stringify(key)}]`);
      if (raw) {
        const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (parsed.total > 0 && parsed.lockedCount === parsed.total && parsed.reason) return parsed.reason;
        return null;
      }
    }
  } catch (e) {
    log(`  [warn] 前置锁章检查异常（回退正常流程）: ${e.message || e}`);
    _sharedLockClient = null;
  }
  return null;
}

export async function replaceBookChapters(title, { includeUnbased = false } = {}) {
  const book = getBook(title);
  if (!book) {
    log(`⚠️ 未找到书籍: ${title}`);
    return;
  }
  const pc = book.publish || {};
  const all = loadPublishChapters(book);
  const max = pc.publishedMax || (all.length ? all[all.length - 1].num : 0);
  const hs = loadPublishedHashes(book);

  // 若存在本地预取的线上章节缓存（.cache-items-<bookId>.json），跳过线上根本不存在的章节，防止连续 15 章找不到而中止
  let onlineNums = null;
  try {
    const cacheFile = path.join(import.meta.dirname, `.cache-items-${pc.bookId}.json`);
    if (fs.existsSync(cacheFile)) {
      const cacheObj = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const keys = Object.keys(cacheObj?.items || cacheObj || {}).map(Number).filter(n => n > 0);
      if (keys.length >= 50) onlineNums = new Set(keys);
    }
  } catch {}

  const PRIORITY_NUMS = new Set([240, 15, 352, 386, 387, 397, 483, 484, 487, 488, 529, 536, 539]);
  // 优先替换每本书末尾最后 60 章（覆盖所有尚在定时排期队列中等待发出的章节，以及最新发布的章节），
  // 确保还未发出的定时章节最先换成精修稿、且避免在最早的已锁定旧章上撞墙；之后再正序替换前中期历史章节。
  const tailCutoff = Math.max(1, max - 60);
  const todo = all
    .filter(c => {
      if (c.num > max) return false;
      if (onlineNums && !onlineNums.has(c.num)) return false;
      const base = hs[String(c.num)];
      if (!base) return includeUnbased || c.num <= 3;
      return base !== c.hash;
    })
    .sort((a, b) => {
      if (title === '大宋权相文天祥') {
        const pa = PRIORITY_NUMS.has(a.num) ? (a.num === 240 ? 0 : 1) : 2;
        const pb = PRIORITY_NUMS.has(b.num) ? (b.num === 240 ? 0 : 1) : 2;
        if (pa !== pb) return pa - pb;
      }
      // 0) 黄金前 5 章（1–5）永远最优先替换上线，确保开篇留存手术第一时间生效
      const aOpen = a.num <= 5 ? 0 : 1;
      const bOpen = b.num <= 5 ? 0 : 1;
      if (aOpen !== bOpen) return aOpen - bOpen;
      if (aOpen === 0) return a.num - b.num;
      const aInTail = a.num >= tailCutoff ? 0 : 1;
      const bInTail = b.num >= tailCutoff ? 0 : 1;
      if (aInTail !== bInTail) return aInTail - bInTail;
      // 在尾段内按章号倒序（从最新定时章往回替，确保尚未发布的可改定时章最先被替换，不被前面已归档锁定的旧章挡住）
      if (aInTail === 0) return b.num - a.num;
      return a.num - b.num;
    })
    .map(c => ({ ...c, mode: 'edit' }));

  if (!todo.length) {
    log(`🎉 《${title}》无待替换章节，跳过。`);
    return;
  }

  // 前置秒级预检：若该书处于番茄「断更作品恢复连载后可修改」整书锁定，直接秒跳过，不再白撞 10 章触风控
  if (pc.bookId) {
    const lockReason = await checkBookModifyLocked(pc.bookId, pc.profilePath);
    if (lockReason) {
      log(`🔒 《${title}》番茄整书锁章中（${lockReason}），待替换 ${todo.length} 章，秒跳过（防风控）。`);
      return;
    }
  }

  log(`========================================`);
  log(`▶ 开始替换《${title}》：待替换 ${todo.length} 章（首章 #${todo[0].num}，末章 #${todo[todo.length - 1].num}）`);

  let fanqieVolumes = [];
  try {
    const fv = await getFanqieVolumes({ profilePath: pc.profilePath, bookId: pc.bookId, onLog: e => log(`  [${e.level}] ${e.msg}`) });
    if (fv.ok && Array.isArray(fv.volumes) && fv.volumes.length > 1) {
      fanqieVolumes = fv.volumes;
      const byNum = new Map();
      for (const vName of fv.volumes) {
        const n = fanqieVolNum(vName);
        if (n != null && !byNum.has(n)) byNum.set(n, vName);
      }
      for (const c of todo) {
        const vn = bookVolNum(c.vol);
        c.volumeText = (vn != null && byNum.get(vn)) || '';
      }
      log(`  已加载番茄分卷列表（共 ${fanqieVolumes.length} 卷）`);
    }
  } catch (e) {
    log(`  读取番茄卷列表跳过: ${e.message || e}`);
  }

  const byNum = new Map(todo.map(c => [c.num, c]));
  let replacedCount = 0;

  const onLog = (e) => {
    const msg = String(e?.msg || '');
    log(`  [${e?.level || 'info'}] ${msg}`);
    const m = msg.match(/✅\s*第\s*(\d+)\s*章编辑成功/);
    if (m) {
      const num = parseInt(m[1], 10);
      const ch = byNum.get(num);
      if (ch && ch.hash) {
        const curHs = loadPublishedHashes(book);
        curHs[String(num)] = ch.hash;
        savePublishedHashes(book, curHs);
        replacedCount++;
      }
    }
  };

  const config = {
    editMode: true,
    bookId: pc.bookId,
    intervalSeconds: pc.intervalSeconds || 2,
    fanqieVolumes,
    useAI: pc.useAI !== false,
  };

  const res = await publishBook({
    profilePath: pc.profilePath,
    bookId: pc.bookId,
    bookName: pc.bookName || book.title,
    chapters: todo,
    config,
    onLog,
  });

  const curHs = loadPublishedHashes(book);
  const remAfter = all.filter(c => {
    if (c.num > max) return false;
    if (onlineNums && !onlineNums.has(c.num)) return false;
    const base = curHs[String(c.num)];
    if (!base) return includeUnbased;
    return base !== c.hash;
  }).length;
  log(`✔ 《${title}》今日替换结束：本轮成功替换 ${replacedCount} 章，剩余待替换 ${remAfter} 章（状态: ${res?.status || 'done'} ${res?.error || ''}）`);
}

const LOCK_FILE = path.join(import.meta.dirname, '.morning-replace.lock');

function acquireSingleInstanceLock() {
  try {
    if (fs.existsSync(LOCK_FILE)) {
      const oldPid = parseInt(fs.readFileSync(LOCK_FILE, 'utf8').trim(), 10);
      if (oldPid && oldPid !== process.pid) {
        try {
          process.kill(oldPid, 0);
          log(`⚠️ 检测到已有替换进程正在运行 (PID=${oldPid})，本实例自动退出以防并发抢占标签页。`);
          return false;
        } catch {
          // 旧进程已不存在，接管锁文件
        }
      }
    }
    fs.writeFileSync(LOCK_FILE, String(process.pid), 'utf8');
    const cleanup = () => {
      try {
        if (fs.existsSync(LOCK_FILE) && fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid)) {
          fs.unlinkSync(LOCK_FILE);
        }
      } catch {}
    };
    process.on('exit', cleanup);
    process.on('SIGINT', () => { cleanup(); process.exit(0); });
    process.on('SIGTERM', () => { cleanup(); process.exit(0); });
    return true;
  } catch (e) {
    log(`⚠️ 创建单实例锁异常: ${e.message || e}`);
    return true;
  }
}

async function main() {
  if (!acquireSingleInstanceLock()) {
    process.exit(0);
  }
  const onlyRewrittenArg = process.argv.includes('--rewritten-only');
  const priorityFirstArg = process.argv.includes('--priority-first');
  log(`🚀 启动番茄章节批量替换任务 (mode=${onlyRewrittenArg ? 'rewritten-only' : priorityFirstArg ? 'priority-first' : 'all'})...`);
  const ok = await ensureFanqieProfileOpen();
  if (!ok) {
    log(`⛔ 无法启动番茄浏览器环境，任务退出`);
    process.exit(1);
  }
  if (priorityFirstArg) {
    for (const title of REWRITTEN_ONLY_BOOKS) {
      try {
        await replaceBookChapters(title, { includeUnbased: false });
      } catch (e) {
        log(`❌ 《${title}》替换异常: ${e.message || e}`);
      }
    }
    for (const title of FULL_REPLACE_BOOKS) {
      try {
        await replaceBookChapters(title, { includeUnbased: true });
      } catch (e) {
        log(`❌ 《${title}》替换异常: ${e.message || e}`);
      }
    }
    log(`🏁 番茄章节批量替换任务全部执行完毕！`);
    return;
  }
  if (!onlyRewrittenArg) {
    for (const title of FULL_REPLACE_BOOKS) {
      try {
        await replaceBookChapters(title, { includeUnbased: true });
      } catch (e) {
        log(`❌ 《${title}》替换异常: ${e.message || e}`);
      }
    }
  }
  for (const title of REWRITTEN_ONLY_BOOKS) {
    try {
      await replaceBookChapters(title, { includeUnbased: false });
    } catch (e) {
      log(`❌ 《${title}》替换异常: ${e.message || e}`);
    }
  }
  log(`🏁 番茄章节批量替换任务全部执行完毕！`);
}

if (import.meta.filename === process.argv[1]) {
  main();
}
