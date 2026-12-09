// 节奏闸（确定性、不靠模型自觉）：治「章越写越长、事务流程当主线、量级不换挡、章末假钩子」。
//
// 病根：skill.mjs 里那几条——「单章 3000–3600 字」「严禁把办手续/对账当章节主线」「禁止连续 ≥2 章
// 事务流程」「格局必须随卷可感升级」——全是写给模型看的说教。长程写作里模型会稳定漂移，而且
// 越漂越顺手：《重生94，我让爸妈替我当首富》11–39 章实测平均 9919 字（规定 3000–3600，超 2.8 倍）、
// 连续 29 章以单据/账目/手续为主线、29 章里主角自有现金 0.62 元 → 10.34 元、书名承诺的「首富」
// 一次都没兑现。每一条都踩了 skill.mjs 白纸黑字的红线，但没有任何东西拦得住它。
//
// 教训跟当初「……」雪球一模一样：规则写在 prompt 里是建议，量在代码里才是闸。
//
// 与 deslop 的分工：排版能机械矫正（deslop 直接改字，改完就干净了）；节奏不能——拆章要起章名、
// 补爽点要写情节，只有模型自己动笔。所以本闸只做两件事：
//   ① 用确定性指标量出病灶（章长/流程密度/量级曲线/钩子类型）
//   ② 生成一条「退回自纠」指令交给上层注入，让模型在【本批还没变成下一批上下文之前】就改掉。

import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { loadFingerprint, driftOf, driftInstruction } from './stylefp.mjs';
import { chapterFilesInRange } from './deslop.mjs';
import { parseTotalWords } from './books.mjs';

// —— 事务流程词表：这些东西当背景质感可以，当整章主线就是流水账 ——
const PAPERWORK = ['单据', '抬头', '报价', '比价', '执照', '验收', '结款', '备案', '发票', '收据',
  '对账', '盘点', '清点', '登记', '手续', '批文', '公文', '卷宗', '账本', '账目', '存根', '凭据',
  '采购单', '介绍信', '盖章', '签字', '经手人', '工商', '税务', '报销'];

// 悬疑/刑侦/破案题材豁免词：查案必须翻卷宗、查登记、看签字/经手人/存根，不能把查案当成经商流水账判事故
const MYSTERY_GENRE_RE = /(悬疑|刑侦|破案|推理|凶案|碎尸|法医|探案|神探|命案|缉凶|公案|灵异|怪谈)/;
const PAPERWORK_MYSTERY_EXEMPT = new Set([
  '卷宗', '备案', '签字', '经手人', '登记', '凭据', '公文', '执照', '存根', '盘点', '清点', '手续', '介绍信', '盖章',
]);
const PAPERWORK_MYSTERY = PAPERWORK.filter(w => !PAPERWORK_MYSTERY_EXEMPT.has(w));

// 章名另有一份更宽的词表：章名只有几个字，口语说法（「这单得挂我妈名下」「这活能不能走厂里的账」）
// 用正式词表扫不出来，但章名叫这个就说明整章主线是那张单子。章名短，放宽不易误伤。
const PAPERWORK_TITLE = [...PAPERWORK, '名下', '单子', '这单', '那单', '走账', '入账', '账上', '抵账', '上单'];
const PAPERWORK_TITLE_MYSTERY = [...PAPERWORK_MYSTERY, '走账', '入账', '账上', '抵账', '上单'];

// —— 假钩子词表：章末总结/抒情/预告/预言报幕，skill.mjs 与 V2.6 硬闸明令判废 ——
const FAKE_HOOK = ['才刚刚开始', '才刚开场', '刚要开场', '拉开了序幕', '等待着他', '等待着我', '命运', '注定', '谁也没想到',
  '谁也想不到', '谁也未曾料到', '未来的日子', '从此以后', '不知道的是', '殊不知', '一切都变了', '悄然', '暗流',
  '这出大戏', '还有场大戏', '还有一场好戏', '今晚不省心', '藏不了几个时辰', '即将迎来'];

// —— 对手服软/打脸信号（弱信号，只做提示不判事故）——
const PAYOFF = ['脸一下子白', '脸色变了', '说不出话', '没敢再', '服软', '认了', '服了', '道歉',
  '低头', '闭嘴', '没想到你', '刮目', '拿下', '签了字', '点了头', '答应了', '认输', '让开'];

const clean = (s) => String(s || '').replace(/\s/g, '');

// 中文数目 → 阿拉伯数（覆盖「一百五十六块八」「两千二百六十七」「三万八」这类口语写法；解析不了返回 NaN）
const CN_DIGIT = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
const CN_UNIT = { 十: 10, 百: 100, 千: 1000, 万: 10000, 亿: 100000000 };
function cnNum(s) {
  if (!s) return NaN;
  let total = 0, section = 0, cur = 0, seen = false;
  for (const ch of s) {
    if (ch in CN_DIGIT) { cur = CN_DIGIT[ch]; seen = true; continue; }
    const u = CN_UNIT[ch];
    if (!u) continue;
    seen = true;
    if (u >= 10000) { total += (section + (cur || 0)) * u; section = 0; cur = 0; }
    else { section += (cur || 1) * u; cur = 0; }
  }
  const n = total + section + cur;
  return seen ? n : NaN;
}

// 前世/未来标记：重生文里主角常拿上辈子的数目作对照（「上辈子我做过的最小一个单子是三十七万」），
// 那是前世的钱，不是本世的战果。量级曲线必须把这类句子剔掉，否则每本重生文开篇就被自己污染。
const PASTLIFE = /上辈子|上一世|前世|重生前|三十年后|后来我才|那时候我/;

// 抽出一章里出现的最大「钱数」——量级换挡的度量衡。同时认阿拉伯数字与中文数目。
// 按句切分后逐句取数：含前世标记的句子整句跳过。
function maxMoney(text) {
  let max = 0;
  for (const sent of String(text).split(/[。！？\n]/)) {
    if (!sent || PASTLIFE.test(sent)) continue;
    for (const m of sent.matchAll(/(\d+(?:\.\d+)?)\s*(万元|万块|万|元|块钱|块)/g)) {
      let v = parseFloat(m[1]);
      if (/^万/.test(m[2])) v *= 10000;
      if (v > max) max = v;
    }
    for (const m of sent.matchAll(/([零〇一二两三四五六七八九十百千万亿]{2,})\s*(万元|万块|万|元|块钱|块)/g)) {
      let v = cnNum(m[1]);
      if (!Number.isFinite(v)) continue;
      if (/^万/.test(m[2])) v *= 10000;
      if (v > max) max = v;
    }
  }
  return max;
}

// —— 文风机械度：治「规范执行到极致 = 公式」——
//
// 病根跟前面几条不一样：不是不守规范，是【太守规范】。bible 里每条单独看都对，叠加执行就成了模板。
// 《重生94》实测（52 章 17.5 万字）：短句(≤10字)占 49%、数目每 92 字一个（规范要求 250–400 字
// 一个实锚，超标 3–4 倍）、「X把Y…」句式 702 句。单看每句都是好细节，连着读三十章就是节拍器。
// 作者的原话：「你不觉得很机械吗」——而闸当时全绿，因为它只量结构不量语言。
//
// 这几样恰好能量化，所以能建闸。量不到的部分（好不好看）仍然只能靠人读。
function styleMetrics(text) {
  const sents = String(text).split(/[。！？\n]/).map(s => s.trim()).filter(s => s.length > 2);
  const n = sents.length || 1;
  const lens = sents.map(s => s.length);
  const short = lens.filter(l => l <= 10).length;
  const long = lens.filter(l => l > 25).length;
  const chars = clean(text).length || 1;
  const nums = (text.match(/[零〇一二两三四五六七八九十百千万]{2,}|\d+(?:\.\d+)?/g) || []).length;
  const ba = sents.filter(s => /[他她我你][^，。]{0,6}把/.test(s)).length;
  // 段落密度：网文最显眼的一根轴。句子指标看不出它——同样的句子并进一段还是拆成三段，
  // shortRatio/avgLen 一模一样，读起来天差地别。实测这本书范本 21.5 字/段、写出来 47.7。
  const paras = String(text).split(/\n+/).map(x => x.trim()).filter(Boolean);
  const pl = paras.map(x => x.replace(/\s/g, '').length);
  // —— 三根"腔调"轴（2026-09-28 补）——
  // 【为什么原来量不出问题】《崇祯》296 章感叹号密度 0.93/千字，第 301 章起跳到 8.46——
  // 全书最刺眼的一个信号，而上面六根轴【一根都碰不到它】：感叹号只被拿去切句子。
  // 同期"如…般/仿佛/宛如"从 0.00 跳到 0.39/千字，旁白喝彩从 1 次跳到 11 次。
  // 这三样合起来就是"爆款爽文腔"，它不改变句长、不改变段长，闸全绿，书已经换了个人写。
  const bang = (text.match(/[！!]/g) || []).length;
  const simile = (text.match(/[如若][^，。！？、\s]{1,8}[般似]|仿佛|宛如|犹如/g) || []).length;
  // 旁白替读者鼓掌：不是人物在说，是叙述者在喊"这有多厉害"
  const cheer = (text.match(/字字诛心|声震|震撼|沸腾|心弦|何曾有|泼天|滚滚回荡|无数人|不由自主|瞬间红了|窒息|骇然|悚然|无不|齐刷刷/g) || []).length;
  const per1k = (v) => +(v / chars * 1000).toFixed(2);
  return {
    avgPara: +(pl.reduce((a, b) => a + b, 0) / (pl.length || 1)).toFixed(1),
    shortRatio: +(short / n).toFixed(3),          // 短句(≤10字)占比
    longRatio: +(long / n).toFixed(3),            // 长句(>25字)占比——太低说明节奏没被拉开
    avgLen: +(lens.reduce((a, b) => a + b, 0) / n).toFixed(1),
    numPer: nums ? Math.round(chars / nums) : 9999,   // 多少字出现一个数目
    baRatio: +(ba / n).toFixed(3),                // 「X把Y…」句式占比
    bangPerK: per1k(bang),                        // 感叹号/千字
    similePerK: per1k(simile),                    // 「如…般/仿佛/宛如」/千字
    cheerPerK: per1k(cheer),                      // 旁白喝彩/千字
  };
}

export { styleMetrics };

// 从这本书自己的范本量出目标值。
//
// 【为什么必须这样】原来 LIM 是我写死的（短句上限 45%、长句下限 8%），
// 那是一套纯文学审美。作者认可的网文范本短句占 78%——按写死的闸，
// 范本自己就是"文风机械"，闸会命令模型把它并回长句。
// 实测代价：这本书挑了 21.5 字/段的范本，闸打回去一条"把相邻的两三个短句
// 并成一个带从句的长句"，三章写出来 47.7 / 39.6 / 43.9 字/段——比不挂范本还硬。
//
// 所以有范本时一律以范本为准：范本怎么写，就是这本书的"对"。
// 没范本才退回写死的 LIM。
export function refTargets(bookDir) {
  let files = [];
  const dir = path.join(bookDir, 'style_refs');
  try { files = fs.readdirSync(dir).filter(f => /\.(txt|md)$/i.test(f)); } catch { return null; }
  if (!files.length) return null;
  let text = '';
  for (const f of files) {
    try { text += fs.readFileSync(path.join(dir, f), 'utf8') + '\n'; } catch {}
  }
  if (clean(text).length < 300) return null;   // 太少量不准，不如不锚
  const m = styleMetrics(text);
  return { shortRatio: m.shortRatio, longRatio: m.longRatio, avgPara: m.avgPara, avgLen: m.avgLen,
           numPer: m.numPer, baRatio: m.baRatio };
}

// 单章体检
export function inspectChapter(fp, num, std = {}) {
  const raw = fs.readFileSync(fp, 'utf8');
  const title = path.basename(fp).replace(/\.txt$/, '').replace(/^\d+/, '');
  const chars = clean(raw).length;
  const paras = raw.split(/\n\s*\n/).map(s => s.trim()).filter(Boolean);
  const last = paras[paras.length - 1] || '';

  // 事务流程密度：章名命中是强信号（整章就叫这个名字），正文按每千字命中数算
  // 悬疑/刑侦题材剔除「卷宗/登记/签字」等查案必用词，只抓纯报账词
  const pwTitleList = std.isMystery ? PAPERWORK_TITLE_MYSTERY : PAPERWORK_TITLE;
  const pwBodyList = std.isMystery ? PAPERWORK_MYSTERY : PAPERWORK;
  const inTitle = pwTitleList.filter(w => title.includes(w));
  let hits = 0;
  for (const w of pwBodyList) hits += (raw.split(w).length - 1);
  const per1k = chars ? (hits / chars) * 1000 : 0;
  const paperwork = inTitle.length > 0 || per1k >= 3;

  // 章末钩子：有对话/具体事件才算真钩子；纯叙述又命中假钩子词表 = 判废
  const hasDialogue = /[「」『』“”]/.test(last);
  const fake = FAKE_HOOK.filter(w => last.includes(w));
  const hookOk = hasDialogue || (fake.length === 0 && last.length <= 120);

  return {
    num, title, chars, paperwork, paperworkWords: inTitle, paperworkPer1k: +per1k.toFixed(1),
    style: styleMetrics(raw),
    money: maxMoney(raw), hookOk, fakeHookWords: fake,
    payoff: PAYOFF.some(w => raw.includes(w)),
    overlong: chars > (std.hardMax || 6000),
    over: chars > Math.round((std.targetCharsHi || 3600) * 1.2),
    under: chars < (std.minChars || std.targetCharsLo || 3000),
  };
}

// 扫一段章号区间，出体检结论。lookback：往前多看几章，用来判断「连续」类问题与量级曲线。
export function pacingScan(bookDir, from, to = 0, { std = {}, lookback = 6 } = {}) {
  const tgt = refTargets(bookDir);   // 这本书范本量出来的目标值（没范本就是 null）
  let bibleHead = '';
  try { bibleHead = fs.readFileSync(path.join(bookDir, 'novel_bible.md'), 'utf8').slice(0, 2500); } catch {}
  const isMystery = Boolean(std.isMystery) || MYSTERY_GENRE_RE.test(String(std.genre || '') + '\n' + bibleHead);
  const bibleWordsMatch = bibleHead.match(/总字数[：:]\s*([^\n|]+)/);
  const totalWords = parseTotalWords(std.totalWords || (bibleWordsMatch ? bibleWordsMatch[1] : ''));
  const isShortStory = totalWords > 0 && totalWords <= 150000;
  const effStd = { ...std, isMystery };

  const files = chapterFilesInRange(bookDir, Math.max(1, from - lookback), to);
  const all = [];
  for (const { num, path: fp } of files) {
    try { all.push(inspectChapter(fp, num, effStd)); } catch { /* 读不了就跳过，闸不阻断写作 */ }
  }
  const fresh = all.filter(c => c.num >= from);
  const issues = [];
  const tgtLo = std.targetCharsLo || 3000, tgtHi = std.targetCharsHi || 3600;

  // 1) 章长——最硬的一条，也是最好修的一条（拆章几乎不用改正文）
  const overlong = fresh.filter(c => c.overlong);
  const over = fresh.filter(c => c.over && !c.overlong);
  if (overlong.length) {
    issues.push({
      kind: 'overlong', level: 'error', chapters: overlong.map(c => c.num),
      msg: `第 ${overlong.map(c => c.num).join('、')} 章超长（${overlong.map(c => c.chars).join('/')} 字，上限 ${std.hardMax || 6000}）`,
      fix: `把这些章按场景拆成每章 ${tgtLo}–${tgtHi} 字的独立章：一章一个完整小事件 + 一个未解钩子，每个新章按 bible 的取名口味起台词体/疑问体章名（先在 chapter_index.md 全表查重），重排后续章号并更新 chapter_index.md。正文尽量不动，只拆不重写。`,
    });
  } else if (over.length) {
    issues.push({
      kind: 'over', level: 'warn', chapters: over.map(c => c.num),
      msg: `第 ${over.map(c => c.num).join('、')} 章偏长（${over.map(c => c.chars).join('/')} 字，目标 ${tgtLo}–${tgtHi}）`,
      fix: `下一批把单章压回 ${tgtLo}–${tgtHi} 字：一章只写一个小事件，写满就收在钩子上，别把三个场景塞进一章。`,
    });
  }

  // 1b) 章太短——bible 写的是【硬下限】。注意退回时要说清补的是戏不是字：
  // 让模型「写够字数」最容易招来注水（复述、绕圈、拉长对话），那比短章更难治。
  const under = fresh.filter(c => c.under);
  if (under.length) {
    const min = std.minChars || tgtLo;
    issues.push({
      kind: 'under', level: 'error', chapters: under.map(c => c.num),
      msg: `第 ${under.map(c => c.num).join('、')} 章不足硬下限（${under.map(c => c.chars).join('/')} 字，下限 ${min}）`,
      fix: `把这些章补到 ${tgtLo}–${tgtHi} 字。**补的是戏，不是字**：加一个具体场景、一次交锋、一个转折或一处代价浮现，让这一章多推进一件事。严禁靠复述前情、拉长对话、加形容词、原地绕圈凑字数——那比短章更糟。`,
    });
  }

  // 2) 事务流程当主线——skill.mjs 明令「禁止连续 ≥2 章」，这里量出来
  let run = 0, runs = [];
  for (const c of all) {
    if (c.paperwork) { run++; if (run >= 2) runs.push(c.num); }
    else run = 0;
  }
  const freshRuns = runs.filter(n => n >= from);
  if (freshRuns.length) {
    const names = fresh.filter(c => c.paperwork).map(c => `${c.num}${c.title}`);
    issues.push({
      kind: 'paperwork', level: 'error', chapters: freshRuns,
      msg: `连续 ≥2 章以事务流程为主线（${names.join('、')}）`,
      fix: `办手续/对账/比价/验收/开单这些只能当障碍、筹码或背景质感，压成段落带过，绝不能占据整章、更不能连着两章。把这几章改写成有对手、有攻防、有代价的场景——流程是那场戏的赌注，不是那场戏本身。`,
    });
  }

  // 3) 量级换挡——重生/经商/升级类的命脉：读者要看见数字往上走（悬疑/刑侦破案与 ≤15万字短篇不按钱数升级衡量）
  const moneys = (!isMystery && !isShortStory) ? all.filter(c => c.money > 0) : [];
  if (moneys.length >= 6) {
    const half = Math.ceil(moneys.length / 2);
    const earlyMax = Math.max(...moneys.slice(0, half).map(c => c.money));
    const lateMax = Math.max(...moneys.slice(half).map(c => c.money));
    if (lateMax <= earlyMax * 1.5) {
      issues.push({
        kind: 'scale', level: 'warn', chapters: fresh.map(c => c.num),
        msg: `量级没换挡：前半段最大 ${earlyMax}，后半段最大 ${lateMax}（应至少上一个台阶）`,
        fix: `主角的处境——钱数、人手、地盘、对手层级——必须随章节可感升级。若已连写十几章还在同一量级的小事上打转，这是节奏事故：收束当前阶段、跳过过程、把舞台推大，让读者看见数字/层级往上走一格。`,
      });
    }
  }

  // 4) 章末假钩子
  const badHook = fresh.filter(c => !c.hookOk);
  if (badHook.length) {
    issues.push({
      kind: 'hook', level: 'warn', chapters: badHook.map(c => c.num),
      msg: `第 ${badHook.map(c => c.num).join('、')} 章章末不是具体钩子（疑似总结/抒情/预告）`,
      fix: `章末钩子必须是具体事件或具体台词：新人物进门／一句挑衅／一个没接的电话／一句「这下麻烦了」。绝不在章末总结、抒情、预告。`,
    });
  }

  // 4b) 文风机械度——太守规范反而写成模板。阈值按《重生94》实测基线定，留出题材差异的余量。
  const S = std.styleLimits || {};
  // 有范本 → 阈值从范本量；没范本 → 退回写死的默认值。
  // 放宽的余量给得比较松（短句 +12 个百分点、长句打 6 折）：闸是拦【明显跑偏】的，
  // 不是拿范本当标尺去卡每一章，那会把书写成范本的复读机。
  // 特例：若范本本身是「单句成段/手机快读」（avgPara <= 22），强行要求补 25 字以上长句会毁掉快读节奏，故豁免 longRatio 下限。
  const RT = tgt || null;
  const isFastReadRef = Boolean(RT && RT.avgPara <= 22);
  const LIM = {
    // 【改过】原来 shortRatio 用 Math.max(0.45, …)、numPer/baRatio 直接写死——
    // 等于给范本留了一层开发者的地板：范本短句只占 20% 的书，闸仍按 45% 判，范本失效。
    // 数目密度和句式扎堆也一样是文风（有的书就爱报数、有的书就爱用「把」字句），
    // 一律改成有范本时从范本量，没范本才退回写死的默认值。
    shortRatio: S.shortRatio ?? (RT ? (isFastReadRef ? Math.max(RT.shortRatio + 0.15, 0.58) : RT.shortRatio + 0.12) : 0.45),
    numPer: S.numPer ?? (RT && RT.numPer < 9999 ? Math.round(RT.numPer * 0.6) : 150),
    baRatio: S.baRatio ?? (RT ? RT.baRatio + 0.03 : 0.05),
    longRatio: S.longRatio ?? (RT ? (isFastReadRef ? 0 : RT.longRatio * 0.6) : 0.08),
    avgPara: RT ? RT.avgPara * 1.5 : 0, // 段落密度：只有有范本时才判（0=不判）
  };
  const bad = { short: [], num: [], ba: [], flat: [], para: [] };
  for (const c of fresh) {
    const m = c.style || {};
    if (m.shortRatio > LIM.shortRatio) bad.short.push(`${c.num}(${Math.round(m.shortRatio * 100)}%)`);
    if (m.numPer < LIM.numPer) bad.num.push(`${c.num}(每${m.numPer}字)`);
    if (m.baRatio > LIM.baRatio) bad.ba.push(`${c.num}(${Math.round(m.baRatio * 100)}%)`);
    if (m.longRatio < LIM.longRatio) bad.flat.push(`${c.num}`);
    if (LIM.avgPara && m.avgPara > LIM.avgPara) bad.para.push(`${c.num}(${m.avgPara}字/段)`);
  }
  const styleBits = [];
  if (bad.short.length) styleBits.push(`短句(≤10字)过半：${bad.short.join('、')}——一半句子不到十个字，读起来像节拍器`);
  if (bad.num.length) styleBits.push(`数目堆砌：${bad.num.join('、')}——密到读者记不住，实锚就不再是实锚，是账本`);
  if (bad.ba.length) styleBits.push(`「X把Y…」句式扎堆：${bad.ba.join('、')}`);
  if (bad.flat.length) styleBits.push(`全章没有长句把节奏拉开：${bad.flat.join('、')}`);
  if (bad.para.length) styleBits.push(`段落比本书范本厚得多（范本 ${RT ? RT.avgPara : '?'} 字/段）：${bad.para.join('、')}`);
  // 【关键】给出【这一章具体要改几处】。模型没法在写的时候统计自己的短句占比——
  // 比例类要求靠 prompt 天生无效（实测：把上限写进 skill 后，短句 0.488→0.480、
  // 数目 95→85 字一个、把字句 0.066→0.091，全无改善甚至更差）。必须换算成可执行的条数。
  const todo = [];
  for (const c of fresh) {
    const m = c.style || {}; const bits = [];
    const sents = Math.round(c.chars / Math.max(1, m.avgLen || 14));
    if (m.shortRatio > LIM.shortRatio) {
      const now = Math.round(sents * m.shortRatio), want = Math.floor(sents * LIM.shortRatio);
      bits.push(`短句约 ${now} 句（全章约 ${sents} 句），**至少合并掉 ${Math.max(1, now - want)} 句**——把相邻的两三个短句并成一个带从句的长句`);
    }
    if (m.numPer < LIM.numPer) {
      const now = Math.round(c.chars / Math.max(1, m.numPer)), want = Math.floor(c.chars / LIM.numPer);
      bits.push(`出现数目约 ${now} 处，**删到 ${Math.max(1, want)} 处以内**（只留改变局面的那几笔，其余换成"块把钱""小半麻袋""一沓"）`);
    }
    if (m.baRatio > LIM.baRatio) {
      const now = Math.round(sents * m.baRatio);
      bits.push(`「把…」动作句约 ${now} 句，**留不超过 3 句**，其余换写法或直接删掉动作`);
    }
    if (m.longRatio < LIM.longRatio) bits.push(`全章几乎没有 25 字以上的长句，**至少补 ${Math.max(2, Math.round(sents * 0.1))} 个**`);
    if (LIM.avgPara && m.avgPara > LIM.avgPara) {
      // 拆段是最好修的一条：一个字都不用改，只动换行。
      const nowP = Math.max(1, Math.round(c.chars / Math.max(1, m.avgPara)));
      const wantP = Math.max(1, Math.round(c.chars / Math.max(1, RT.avgPara)));
      bits.push(`段落 ${m.avgPara} 字/段（本书范本 ${RT.avgPara}），现在约 ${nowP} 段，**拆到 ${wantP} 段上下**——只加换行，一个字都不要改`);
    }
    if (bits.length) todo.push(`  · **第 ${c.num} 章**：` + bits.join('；'));
  }
  if (styleBits.length) {
    const heavy = bad.short.length + bad.num.length >= Math.max(2, Math.ceil(fresh.length * 0.6));
    issues.push({
      kind: 'style', level: heavy ? 'error' : 'warn', chapters: fresh.map(c => c.num),
      msg: '文风机械：' + styleBits.join('；'),
      fix: [
        '这不是没守规范，是【太守规范】——每条单独看都对，叠加执行就成了模板。',
        '',
        '**逐章要改的量（照着数改，别凭感觉）**：',
        todo.join('\n'),
        '',
        '就地改：',
        // 【实测教训】这几条原来是【无条件】拼上去的：任何一项指标出问题，四条全发。
        // 结果第 1 章只是数目太密，却收到一条"把相邻的两三个短句并成一个带从句的长句"，
        // 而它的短句占比是 25%（上限 45%）——闸转头把范本刚拉短的节奏并了回去，
        // 三章写出 47.7/39.6/43.9 字/段，比不挂范本还硬。所以只发真正触发的那条。
        ...(bad.short.length || bad.flat.length
          ? ['  · **句长真正拉开**：把相邻的两三个短句并成一个带从句的长句，让节奏有起伏；不要靠堆短句制造"不均匀"——那是另一种单调。'] : []),
        ...(bad.para.length
          ? ['  · **段落拆开**：向本书 `style_refs/` 里范本的换行密度看齐。同一个动作序列可以拆成几段，转折、要害、情绪落点单句成段。**只动换行，一个字不改。**'] : []),
        ...(bad.num.length
          ? ['  · **数目大幅删减**：只在【这一笔钱/这个数改变了局面】时报数字，其余一律换成"块把钱""小半麻袋""一沓"。实锚的主力是物件、身体感觉、具体动作，不是每段砸一个数目。'] : []),
        ...(bad.ba.length
          ? ['  · **动作小节拍不要每句都挂**：三句对白最多一句带动作；「把…往…一磕/一撂/一扔」全章不超过三次，其余换写法或干脆不写。'] : []),
        '',
        RT ? '本书文风以 `style_refs/` 里的范本原文为准。上面这些只是量出来的偏差，**改的方向一律向范本看齐**，不要向这几行字看齐。' : '',
        '改完不要重写情节、不要改章名、不要动人物和台词的意思，只调语言。',
      ].filter(Boolean).join('\n'),
    });
  }

  // 4c) 台账体积——只增不减会拖垮往后每一批（模型每批都要读它）。
  // 实测：某 27 章的书台账已 6.5 万字符（每章 2400 字，快赶上正文）；《重生94》一度 10.2 万字符，
  // 其中 76,823 是已废弃剧情的分章条目（占 75%）——推倒重写时只加了句「以下不作数」却没删。
  // 跟文风一条同理：写「保持精简」没用，得量出来并给出【删到多少】。
  try {
    const lf = path.join(bookDir, 'continuity_ledger.md');
    const cap = std.ledgerMaxChars || 30000;
    const raw = fs.readFileSync(lf, 'utf8');
    // 有「当前态快照 / 历史区」分区的台账：写作只喂快照（标记行以上），历史区按规范只追加、不压缩、不进上下文。
    // 原来按整份文件量——《国术》台账 10.1 万字符里九成多是历史区，每批都被判"台账超限"事故，
    // 自纠指令还让模型去删历史，和本书 CLAUDE.md「历史区不设长度上限」正面冲突（2026-10-02）。
    // 所以有标记就只量标记行以上那段；没标记的老台账照旧按整份量。
    const mark = raw.indexOf('LEDGER_HISTORY_BELOW');
    const txt = mark >= 0 ? raw.slice(0, raw.lastIndexOf('\n', mark) + 1 || mark) : raw;
    const n = txt.length;
    if (n > cap) {
      // 找出「分章条目」类小节（#### 开头），它们是滚动窗口层，最该被压缩
      // 边界要认【所有层级】的标题：只认 ###/#### 会跨过中间的 ## 节，把一节算成十节那么大
      // （实测风水那本因此把某节报成 104,348 字符，虚高十倍，压缩指令就会指错地方）
      const secs = [...txt.matchAll(/\n#{2,4} ([^\n]{2,60})/g)];
      const sized = secs.map((m, i) => ({
        title: m[1].trim().slice(0, 30),
        size: (i + 1 < secs.length ? secs[i + 1].index : txt.length) - m.index,
      })).sort((a, b) => b.size - a.size);
      const top = sized.slice(0, 5).map(x => `「${x.title}」${x.size} 字符`).join('、');
      issues.push({
        kind: 'ledger', level: 'error', chapters: fresh.map(c => c.num),
        msg: `台账已 ${n} 字符（上限 ${cap}），最大的几节：${top}`,
        fix: [
          `先压缩 \`continuity_ledger.md\`，**至少砍掉 ${n - cap} 字符**（压到 ${cap} 以内）再往下写。`,
          '按这个顺序砍，砍完为止：',
          '  1. **已废弃剧情的分章条目**——推倒重写过的那些段落，整段删掉，别留「以下不作数」的说明；',
          '  2. **已回收的伏笔/欠债**——删掉整条，不要留「已于 XX 章兑现」的尸体；',
          '  3. **超出最近 20 章的细节条目**——每 10 章压成一段摘要，只留还会影响后文的（谁欠谁、什么没了结、哪个数字还要用）；',
          '  4. **人物名册里同一个人的历史流水**——只留「当前处境」一行，就地覆盖，不追加。',
          '**不许动**：人物名册的人名与身份、时间锚、还没回收的伏笔。压缩的是篇幅，不是事实。',
        ].join('\n'),
      });
    }
  } catch { /* 没有台账文件就不管 */ }

  // 5) 爽点节拍（弱信号，只提示）——长期只铺不发＝劝退
  if (fresh.length >= 5 && !fresh.some(c => c.payoff)) {
    issues.push({
      kind: 'payoff', level: 'warn', chapters: fresh.map(c => c.num),
      msg: `本批 ${fresh.length} 章没有一次可感的兑现（打脸／服软／拿下／扳回一城）`,
      fix: `每隔几章要给读者一次担心之后的兑现：先让读者替主角捏把汗，再打脸一次、收服一个人、上一个台阶。全程都是讲道理的好人、没有人被顶回去，读者没有理由追下去。`,
    });
  }

  return { chapters: fresh, all, issues, targets: tgt };
}

// 把体检结论写成给模型的「退回自纠」指令。无 error 级问题时返回 null（不打扰）。
export function buildPacingFixInstruction(scan, { warnAlso = false } = {}) {
  const items = scan.issues.filter(i => warnAlso || i.level === 'error');
  if (!items.length) return null;
  const body = items.map((i, k) => `${k + 1}. 【${i.level === 'error' ? '事故' : '偏差'}】${i.msg}\n   → ${i.fix}`).join('\n');
  return `本批刚写完的章节没过【节奏体检】，请先就地修掉下面的问题，再继续写下一批：\n\n${body}\n\n改完把 chapter_index.md 与 continuity_ledger.md 同步更新。不要新写章节，先把这几条改干净。`;
}

// 体检报告落盘到 reviews/，便于人工回看（不阻断）。
export function writePacingReport(bookDir, scan, tag = '') {
  const dir = path.join(bookDir, 'reviews');
  try { fs.mkdirSync(dir, { recursive: true }); } catch {}
  const lines = ['# 节奏体检' + (tag ? `（${tag}）` : ''), '',
    '| 章 | 字数 | 流程主线 | 最大钱数 | 钩子 | 短句占比 | 几字一个数 | 均句长 | 字/段 |',
    '|---|---|---|---|---|---|---|---|---|'];
  for (const c of scan.chapters) {
    const m = c.style || {};
    lines.push(`| ${c.num}${c.title} | ${c.chars} | ${c.paperwork ? '是' : ''} | ${c.money || ''} | ${c.hookOk ? 'ok' : '假钩子'} | ${Math.round((m.shortRatio || 0) * 100)}% | ${m.numPer || ''} | ${m.avgLen || ''} | ${m.avgPara || ''} |`);
  }
  if (scan.targets) {
    lines.push('', `> 阈值锚在本书范本上：短句 ${Math.round(scan.targets.shortRatio * 100)}%、长句 ${Math.round(scan.targets.longRatio * 100)}%、${scan.targets.avgPara} 字/段。`
      + '判的是「有没有明显跑偏」，不是「像不像范本」。');
  } else {
    lines.push('', '> 本书没挂范本，阈值用的是写死的默认值。挂一段范本会更准——闸会改成按范本判。');
  }
  lines.push('', '## 结论', '');
  if (!scan.issues.length) lines.push('全部通过。');
  for (const i of scan.issues) lines.push(`- **${i.level === 'error' ? '事故' : '偏差'}｜${i.kind}**：${i.msg}\n  - ${i.fix}`);
  const body = lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
  const fp = path.join(dir, `节奏体检${tag ? '-' + tag : ''}.md`);
  // reviews/ 里的那份【只是给人看的副本】。2026-09-28 实测：模型能照着格式手写一份
  // 「顺利通过节奏闸！」放进 reviews/，一批 25 章伪造了 9 份，真闸报的偏差一条没改。
  // 所以判据那份落到 .studio/gates/——编排器的目录，写作 agent 没有理由去写它——
  // 并存内容指纹。副本被改不影响判断；判据被改，比对时认得出来。
  try { fs.writeFileSync(fp, body, 'utf8'); } catch {}
  try {
    const gdir = path.join(bookDir, '.studio', 'gates');
    fs.mkdirSync(gdir, { recursive: true });
    const sha = crypto.createHash('sha1').update(body, 'utf8').digest('hex').slice(0, 16);
    fs.writeFileSync(path.join(gdir, `pacing-${tag || 'all'}.json`), JSON.stringify({
      tag, at: new Date().toISOString(), sha, passed: !scan.issues.length,
      issues: scan.issues.map(i => ({ level: i.level, kind: i.kind, msg: i.msg })),
      chapters: scan.chapters.map(c => ({ num: c.num, style: c.style })),
    }, null, 2), 'utf8');
  } catch {}
  return fp;
}

// 这一批的判据：只认 .studio/gates 里那份，不认 reviews/ 里的副本。
// 找不到判据 = 闸没跑过，【不等于通过】——这条是整个强制力的地基，别改成默认放行。
export function gateVerdict(bookDir, tag) {
  try {
    const v = JSON.parse(fs.readFileSync(path.join(bookDir, '.studio', 'gates', `pacing-${tag}.json`), 'utf8'));
    return { ran: true, passed: !!v.passed, issues: v.issues || [], at: v.at };
  } catch { return { ran: false, passed: false, issues: [] }; }
}

// 写后节奏闸：给 statelessWriter / cowrite 用。返回 { issues, instruction }；instruction 非空则上层注入退回自纠。
export function pacingGate(bookDir, from, to, onLog = () => {}, { std = {}, warnAlso = false, report = true } = {}) {
  const scan = pacingScan(bookDir, from, to, { std });
  // 📐 文风指纹：跟【这本书自己已写的几百章】比，不是跟写死的阈值比。
  // 这一道是 2026-09-28 补的，补的正是上面那些轴全绿、书却换了个人写的那种漏。
  // 指纹只在 gate.json 里有才判——新书没写够 20 章时分布不可信，宁可不判。
  const drift = [];
  try {
    const fp = loadFingerprint(bookDir);
    if (fp) {
      for (const c of scan.chapters) {
        const d = driftOf(c.style || {}, fp);
        if (d.length) drift.push({ num: c.num, title: c.title, drift: d });
      }
    }
  } catch (e) { onLog({ level: 'warn', msg: '文风指纹异常（不阻断）：' + (e.message || e) }); }
  if (drift.length) {
    scan.issues.push({
      level: 'error', kind: 'drift',
      msg: `文风漂移：第 ${drift.map(d => d.num).join('、')} 章跟本书前文不是一个调子（${
        [...new Set(drift.flatMap(d => d.drift.map(x => x.label)))].join('、')}）`,
      fix: '照 driftInstruction 逐章改；判据是本书已写章的分布，不是写死的阈值。',
    });
    scan.drift = drift;
  }
  for (const i of scan.issues) {
    onLog({ level: i.level === 'error' ? 'warn' : 'info', msg: `${i.level === 'error' ? '⛔ 节奏事故' : '⚠ 节奏偏差'}：${i.msg}` });
  }
  if (report && scan.chapters.length) writePacingReport(bookDir, scan, `${from}-${to}`);
  const parts = [buildPacingFixInstruction(scan, { warnAlso }), drift.length ? driftInstruction(drift) : '']
    .filter(Boolean);
  const NL = String.fromCharCode(10);
  const SEP = NL + NL + '────────' + NL + NL;
  return { issues: scan.issues, instruction: parts.join(SEP) || '', scan };
}
