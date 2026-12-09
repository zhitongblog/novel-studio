// 批次级多章多样性与跨章接缝硬闸（batchgate.mjs）
// 根因（2026-12-08 写作系统进化 V2）：
//   单章闸（chapgate / tone_gate）每次只看 1 章，看不见「连着 5 章都拿天气/风雪开头」、
//   「10 章里冒出 40 次冷笑/一拍桌子」、「相邻两章接缝处把上章结尾重演一遍」这类跨章结构病。
//   本模块把批次级质检做成确定性代码，直接挂进 afterbatch.mjs 与 CLI。

import fs from 'node:fs';
import path from 'node:path';

const WEATHER_OPEN_RE = /^(?:(?:秋|春|夏|冬|夜|寒|冷|微|晚|晨|山|北|南|东|西|细|大|暴|骤|狂|阴|浓|薄|残|漫天)?[风雪雨雾霜雷云霞]|天色|天光|日头|残月|乌云|暮色|夜色|晨光|夕阳|初春|深秋|盛夏|寒冬|一场(?:夜|秋|春|大)?[风雨雪])/;
const DIALOGUE_OPEN_RE = /^[“"「『]/;

const ENDING_CLICHE_RE = /按[了住着][^。！？\n]{0,8}刀柄|摩挲着[^。！？\n]{0,8}刀柄|宛如蛰伏|都瞧好了|(?:这出|今天这出|今晚这出|明天这出|头一场|真正的|一场)(?:大戏|好戏|重头戏)|好戏(?:才刚刚|马上|开场|开锣|还在后头)|这出戏[^。！？\n]{0,10}(?:开场|开锣|怎么唱|怎么演)|才刚要开场|盯着台上[^。！？\n]{0,14}盯着台下|静静望向遥远的|真正的[^。！？\n]{0,6}才刚刚开始|隐隐觉得[^。！？\n]{0,36}(?:不省心|不太平|不妙|出事|不对劲)|还有一?场(?:大戏|好戏)|即将迎来[^。！？\n]{0,8}(?:血浪|风暴|杀劫)|不祥的预感|藏不了几个时辰|活不过几个时辰|蹦跶不了几[天日]|怕是要闹大动静|把刀磨亮|注定不平静|注定是个不眠|收网的钢刀/;
const PROPHETIC_NARRATOR_RE = /谁也想不到[^。！？\n]{0,14}(?:风暴|血雨|大祸|变故|杀机|一场)|谁也没料到[^。！？\n]{0,14}(?:风暴|血雨|竟会搞出|大祸)|谁也未曾料到|浑然不知[^。！？\n]{0,14}(?:风暴|杀机|危机|一场)|一场风暴正|正有一[盏柄张道][^。！？\n]{0,14}等着入夜/;

// 跨章高频动作/表情口癖（按每 10 章总频次监控）
const DEFAULT_BATCH_TICS = [
  { word: '好家伙', maxPer10: 5 },
  { word: '冷笑', maxPer10: 18 },
  { word: '一拍桌子', maxPer10: 10 },
  { word: '深吸一口气', maxPer10: 8 },
  { word: '眉头一皱', maxPer10: 10 },
  { word: '眼神一凛', maxPer10: 6 },
  { word: '嘴角', maxPer10: 12 },
  { word: '不由得', maxPer10: 10 },
  { word: '心中暗道', maxPer10: 6 },
];

function hzOnly(s) {
  return String(s || '').replace(/[^\u4e00-\u9fff]/g, '');
}

function ngrams(str, n = 6) {
  const s = hzOnly(str);
  const set = new Set();
  for (let i = 0; i <= s.length - n; i++) set.add(s.slice(i, i + n));
  return set;
}

export function classifyOpening(firstPara) {
  const p = String(firstPara || '').trim();
  if (!p) return 'empty';
  if (DIALOGUE_OPEN_RE.test(p)) return 'dialogue';
  if (WEATHER_OPEN_RE.test(p)) return 'weather';
  return 'scene_action';
}

// 核心纯函数：chapters = [{ num, title, text }]（按章号升序）
export function scanBatchDiversity(chapters, cfg = {}) {
  const list = [...(chapters || [])].sort((a, b) => (a.num || 0) - (b.num || 0));
  const n = list.length;
  const problems = [];
  const warnings = [];
  if (n < 3) {
    return { ok: true, count: n, problems, warnings, weatherOpens: [], endingCliches: [], ticSpikes: [], seamOverlaps: [] };
  }

  const maxWeatherRatio = cfg.maxWeatherOpenRatio ?? 0.25;
  const maxWeatherStreak = cfg.maxWeatherStreak ?? 2;
  const seamOverlapLimit = cfg.maxSeamOverlap ?? 0.28;

  const weatherOpens = [];
  let curWeatherStreak = 0;
  let maxObservedWeatherStreak = 0;
  const streakChapters = [];

  const endingCliches = [];
  const ticCounts = new Map();
  const tics = Array.isArray(cfg.batchTics) && cfg.batchTics.length ? cfg.batchTics : DEFAULT_BATCH_TICS;
  for (const t of tics) ticCounts.set(t.word, 0);

  const parsed = list.map(ch => {
    const paras = String(ch.text || '').split(/\r?\n+/).map(s => s.trim()).filter(Boolean);
    return { ...ch, paras };
  });

  for (const ch of parsed) {
    const openType = classifyOpening(ch.paras[0] || '');
    if (openType === 'weather') {
      weatherOpens.push({ num: ch.num, sample: (ch.paras[0] || '').slice(0, 22) });
      curWeatherStreak++;
      if (curWeatherStreak > maxObservedWeatherStreak) {
        maxObservedWeatherStreak = curWeatherStreak;
      }
      if (curWeatherStreak > maxWeatherStreak) {
        streakChapters.push(ch.num);
      }
    } else {
      curWeatherStreak = 0;
    }

    // 章尾模具与预言报幕检查（V2.6 升级：末 4 段 + 全篇上帝视角剧透）
    const tailText = ch.paras.slice(-4).join('\n');
    const endMatches = [
      ...(tailText.match(new RegExp(ENDING_CLICHE_RE.source, 'g')) || []),
      ...(String(ch.text || '').match(new RegExp(PROPHETIC_NARRATOR_RE.source, 'g')) || []),
    ];
    if (endMatches.length) {
      endingCliches.push({ num: ch.num, hits: endMatches });
    }

    // 跨章口癖累计
    const body = String(ch.text || '');
    for (const t of tics) {
      let idx = body.indexOf(t.word);
      let c = 0;
      while (idx !== -1) { c++; idx = body.indexOf(t.word, idx + t.word.length); }
      ticCounts.set(t.word, (ticCounts.get(t.word) || 0) + c);
    }
  }

  // 1. 天气/景色开篇占比与连发检查
  const weatherRatio = weatherOpens.length / n;
  if (n >= 5 && weatherRatio > maxWeatherRatio) {
    problems.push(`批次天气/景物开篇偏高：${weatherOpens.length}/${n} 章（${(weatherRatio * 100).toFixed(0)}%，上限 ${(maxWeatherRatio * 100).toFixed(0)}%，如第 ${weatherOpens.slice(0, 4).map(x => x.num).join('、')} 章）`);
  }
  if (maxObservedWeatherStreak > maxWeatherStreak) {
    problems.push(`出现连续 ${maxObservedWeatherStreak} 章以天气/景物开篇（上限连发 ${maxWeatherStreak} 章，触线章：第 ${streakChapters.join('、')} 章）`);
  }

  // 2. 章尾摆拍模具检查
  if (endingCliches.length) {
    problems.push(`章尾摆拍/报幕模具 ${endingCliches.length} 章：${endingCliches.slice(0, 5).map(x => `第${x.num}章(${x.hits.join('/')})`).join('、')}`);
  }

  // 3. 跨章高频口癖膨胀检查（按每 10 章折算）
  const ticSpikes = [];
  for (const t of tics) {
    const total = ticCounts.get(t.word) || 0;
    const per10 = +(total / n * 10).toFixed(1);
    if (n >= 5 && per10 > t.maxPer10) {
      ticSpikes.push({ word: t.word, total, per10, limit: t.maxPer10 });
    }
  }
  if (ticSpikes.length) {
    warnings.push(`跨章动作/表情口癖偏密（每10章）：${ticSpikes.map(x => `「${x.word}」${x.per10}次(上限${x.limit})`).join('、')}`);
  }

  // 4. 跨章接缝重复复述检查（Ch N 尾 2 段 vs Ch N+1 首 2 段 6-gram 覆盖率）
  const seamOverlaps = [];
  for (let i = 0; i < parsed.length - 1; i++) {
    const a = parsed[i], b = parsed[i + 1];
    if (b.num !== a.num + 1) continue;
    const tailA = a.paras.slice(-2).join('');
    const headB = b.paras.slice(0, 2).join('');
    const gA = ngrams(tailA, 6);
    const gB = ngrams(headB, 6);
    if (gA.size < 10 || gB.size < 10) continue;
    let inter = 0;
    for (const g of gB) if (gA.has(g)) inter++;
    const ratio = inter / Math.min(gA.size, gB.size);
    if (ratio > seamOverlapLimit) {
      seamOverlaps.push({ from: a.num, to: b.num, ratio: +ratio.toFixed(2) });
    }
  }
  if (seamOverlaps.length) {
    problems.push(`跨章接缝疑似复述上章结尾（6-gram 重叠 >${Math.round(seamOverlapLimit * 100)}%）：${seamOverlaps.map(x => `${x.from}→${x.to}(${Math.round(x.ratio * 100)}%)`).join('、')}`);
  }

  return {
    ok: problems.length === 0,
    count: n,
    weatherOpens,
    weatherRatio: +weatherRatio.toFixed(2),
    maxObservedWeatherStreak,
    endingCliches,
    ticSpikes,
    seamOverlaps,
    problems,
    warnings,
  };
}

export function loadChaptersInRange(bookDir, from = 1, to = 999999, vol = '') {
  const root = path.join(bookDir, 'chapters');
  const out = [];
  const walk = (dir, curVol = '') => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (vol && e.name !== vol) continue;
        walk(p, e.name);
        continue;
      }
      if (!e.name.endsWith('.txt') || e.name.startsWith('_')) continue;
      const m = e.name.match(/^(\d{1,4})_(.+)\.txt$/);
      if (!m) continue;
      const num = parseInt(m[1], 10);
      if (num < from || num > to) continue;
      out.push({ num, title: m[2].trim(), vol: curVol, file: p, text: fs.readFileSync(p, 'utf8') });
    }
  };
  walk(root);
  out.sort((a, b) => a.num - b.num);
  return out;
}

export function batchDiversityGate(bookDir, from, to, onLog = () => {}, opts = {}) {
  const chapters = loadChaptersInRange(bookDir, from, to, opts.vol || '');
  if (chapters.length < 3) return { ok: true, count: chapters.length, instruction: '' };
  let cfg = {};
  try {
    const gate = JSON.parse(fs.readFileSync(path.join(bookDir, 'gate.json'), 'utf8'));
    cfg = gate?.batchGate || {};
  } catch {}
  const res = scanBatchDiversity(chapters, cfg);
  if (res.warnings.length) {
    for (const w of res.warnings) onLog({ level: 'warn', msg: `📊 批次体检提示：${w}` });
  }
  if (res.ok) {
    onLog({ level: 'info', msg: `✅ 批次多样性与接缝闸通过（${chapters.length} 章，天气开篇 ${res.weatherOpens.length}/${chapters.length}，接缝复述 0 处）` });
    return { ...res, instruction: '' };
  }
  const msg = `⚠️ 批次多样性与接缝闸未通过（第 ${from}-${to} 章）：\n` + res.problems.map(p => `  - ${p}`).join('\n');
  onLog({ level: 'warn', msg });
  return {
    ...res,
    instruction: msg + '\n请修改上述开篇雷同、章尾模具或跨章复述接缝后再继续写下一批。',
  };
}
