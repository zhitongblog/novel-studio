// 章节审校闸：写完一章之后，用代码把【人眼才看得出的毛病】捞出来。
//
// 由来：2026-09-20 写《岳飞：跟我讲规矩？那你们输定了》前六章，
// 指标（字数/段落/对话/省略号）全绿、抽样片段也好看，我说了两次"修好了"，
// 结果作者一追问、真去逐行通读，连查出三轮七类问题：
//   ① 006 三处套话（眼底翻起寒芒 / 面色阴狠如狼 / 眼眸宛若两泓冰封的深潭）
//   ② 004 结尾让主角连夜去找里正王荣，005 直接跳到截囚车——【那一夜凭空消失】
//   ③ 同一个里正，004 叫王荣、006 叫张保
//   ④ 006 把日期写成"十月初七"，而初七是第一章囚车过村口那天
//   ⑤ 称谓自相矛盾：001/002 写"五郎""兄弟里行五"，005 叫"大郎"、006 叫"长子"
//   ⑥ 距离自相矛盾：全书"二十里"，006 冒出"三十里外的汤阴县衙"
//   ⑦ 夹在对话中间的法条旁白（普法课）在 005/006 回潮
//
// 【这一条是本模块存在的理由】指标闸量的是形式，逻辑与连续性它一个都抓不到。
// 而上面七类里，只有 ① 能靠关键词抓，其余全要靠"跨章比对"。所以这里做的不是更多指标，
// 是【把上一章和台账当成答案纸，拿新章去对】。
//
// 纪律：只读、只报，绝不改正文。报出来的每一条都要给出可定位的行号或原文片段——
// 报一句"疑似不一致"而不指出在哪，等于把活儿又推回给人。

import fs from 'node:fs';
import path from 'node:path';
import { cleanBookAiTraces } from './deslop.mjs';

// ── 一、套话黑名单（与书内 CLAUDE.md 的「套句黑名单」同源） ──────────────
// 不是绝对禁用，是【高频出现即 AI 味】。命中就该换成具体动作/物件/后果。
// ⚠️【两条来之不易的判据，删之前先读完】
// 一、**要卡的是密度，不是总数。** 2026-09-20 我拿全书绝对数吓过人：说《崇祯》296 章里
//    「顿了顿」37 次是"最明显的 AI 指纹"——算下来 8 章才一次，完全正常。
//    真正的病是岳飞 006 那种：一章里三处（眼底翻起寒芒 + 面色阴狠如狼 + 宛若两泓冰封的深潭）。
//    所以报告要按【每章密度】给轻重，单章 ≥2 处才是事故。
// 二、**黑名单分题材。**「闻言」在现代言情里是 AI 腔，在历史小说里是正常文言
//    （"朱慈烺闻言一愣"没有任何问题）。所以规则可以按 kind 或按词关掉，见 gate.json 的 slopOff。
const SLOP_RULES = [
  ['神态套句', /嘴角(勾起|微扬|抽搐|扯了扯)|勾唇一笑|眸(光|子)?[^。，！？]{0,6}(闪过|流转)|眼[底中][^。，！？]{0,8}(闪过|寒芒|精光|翻起)|瞳孔[一猛]缩|心中[一猛](凛|紧|沉)|后背发凉|冷汗涔涔|挑了挑眉|眼神复杂/g],
  ['转场套话', /闻言|顿了顿|不置可否|意味深长|不动声色|云淡风轻|深吸一口气|若有所思|不为人知/g],
  // 「不得不说」只有当成转场感叹时才是病（"不得不说，这手棋…"）；
  // "怕死却不得不说真话的活口"是正常句子，所以要求它后面紧跟标点。
  ['解释腔', /某种程度上|不得不说[，,。！]|值得一提的是|显而易见|总而言之|换句话说|不知为何|莫名地|一丝不易察觉|有那么一瞬间/g],
  ['万能比喻', /(仿佛|宛若|宛如|犹如)[^。！？]{0,20}(深潭|寒冰|利刃|刀子|野兽|狼|虎|鹰|雕塑|凝固|静止|安静)/g],
  ['脸谱化', /面色(阴狠|狰狞|铁青)如?[狼虎鬼]?|阴狠如狼|狞笑一声|嘿嘿一笑/g],
  // 2026-11-25 融合 lieflat-less-ai-tone 270对同题实测结论：
  // 抓真正高区分度的欧化翻译腔（当…时，）、段首论文连接词（然而，/与此同时，/因此，/此外，）、前置话题壳（对于…来说）。
  // 注意：遵循「卡密度不卡单次」，单章 ≥2 处才判 severity='bad'，单处只作 note，绝不逼出反向机械感。
  ['欧化与连接词', /(?:^|\n)\s{0,3}(?:然而|与此同时|总而言之|换言之)[，,]|当[^，。！？\n]{2,18}(?<!的时候|年|夜|日|天|初|时|场|堂|街|面)时，|对于[^，。！？\n]{2,12}来说[，,]/g],
];

// opts.ignoreKinds：按类关（历史书通常要关「转场套话」里的文言词）
// opts.ignoreWords：按词关（只想放过「闻言」而不想放过「顿了顿」时用）
export function scanSlop(text, { ignoreKinds = [], ignoreWords = [] } = {}) {
  const lines = String(text || '').split(/\r?\n/);
  const hits = [];
  lines.forEach((line, i) => {
    for (const [kind, re] of SLOP_RULES) {
      if (ignoreKinds.includes(kind)) continue;
      const m = line.match(new RegExp(re.source, 'g'));
      if (m) for (const w of m) {
        if (ignoreWords.some(x => w.includes(x))) continue;
        hits.push({ kind, word: w, line: i + 1 });
      }
    }
  });
  // severity：一章里出现两处以上才算事故，单处只作提示（见本段顶部判据一）
  return { hits, count: hits.length, severity: hits.length >= 2 ? 'bad' : hits.length ? 'note' : 'ok' };
}

// ── 二、禁用词（已经出过错、绝不许再出现的写法） ───────────────────────
// 这是最便宜也最有效的一道闸：每修好一处专名/数目矛盾，就把【错的那个写法】钉进禁用表。
// 同类错误从此再也犯不了第二次。
export function scanBanned(text, banned = []) {
  const lines = String(text || '').split(/\r?\n/);
  const hits = [];
  lines.forEach((line, i) => {
    for (const b of banned) {
      const word = typeof b === 'string' ? b : b.word;
      const why = typeof b === 'string' ? '' : (b.why || '');
      if (word && line.includes(word)) hits.push({ word, why, line: i + 1 });
    }
  });
  return { hits, count: hits.length };
}

// ── 三、钩子接续：上一章结尾抛出的人/物，下一章必须接住 ─────────────────
// 004 结尾："他要去的那户人家姓王。"——然后 005 里【王荣出现 0 次】，那一夜就这么没了。
// 读者一定会问"为什么不去找在场的人作证"，而这个问题不答，后面的选择就不成立。
// 做法：取上一章末尾若干字里出现的【已登记专名】，看下一章开头有没有接。
// ⚠️【必须区分"新抛出的钩子"和"一直在场的人"】第一版没区分，于是 003 被误报：
// 002 结尾是姚氏和岳和在灶间说话，003 是岳飞独自进城，这两人不出现完全正常。
// 判据：**在上一章里只露了一两次、且露在结尾**的名字，才是冲着下一章去的钩子；
// 通篇都在的常驻角色（姚氏在 002 里出现四次）只是在场，不是钩子。
// 004 的王荣正好卡在这条线上——全章 2 次、末句才点名——所以它该报、也真报出来了。
// ⚠️【第二种误报：常驻角色在结尾露了个脸】2026-09-21 008 被误报：
// 007 结尾写王荣"缩着脖子溜回村道深处"——他只是个围观的背景人物，全章出现 2 次，
// 正好卡在 maxPrevMentions 里，于是被当成抛出的钩子；而 008 场景已经在相州，
// 王荣留在永和乡不出现完全正常。
// 判据补一条：**在此前各章累计露面够多的，是常驻角色，不是新钩子**。
// 王荣从 004 起累计出现 17 次（2+2+11+2），早就不是新面孔了；
// 而 004 里第一次点他名时累计只有 2 次，那次该报、也确实报了。
export function checkHookContinuity(prevText, nextText, names = [], { tailChars = 400, headChars = 1500, maxPrevMentions = 2, history = '', maxHistoryMentions = 5 } = {}) {
  const prev = String(prevText || '');
  const tail = prev.slice(-tailChars);
  const head = String(nextText || '').slice(0, headChars);
  const full = String(nextText || '');
  const countIn = (hay, n) => hay.split(n).length - 1;
  const hist = String(history || '');
  const raised = names.filter(n => n && tail.includes(n)
    && countIn(prev, n) <= maxPrevMentions
    && countIn(hist, n) <= maxHistoryMentions);
  const dropped = raised.filter(n => !full.includes(n));        // 整章都没出现 = 真的丢了
  const late = raised.filter(n => !dropped.includes(n) && !head.includes(n)); // 出现了但拖到很后面
  return { raised, dropped, late, ok: dropped.length === 0 };
}

// ── 四、旁白解说（普法课）───────────────────────────────────────────
// 本书最忌讳、也最容易回潮的毛病：把法条整段讲给读者听。
// 005 一度有三处夹在对话中间的法条旁白，006 有一处。特征很稳定：
//   段落里法条词密集 + 没有引号（不是人物在说）+ 没有动作（不是在做事）。
const LAW_WORDS = /刑统|律法|律条|按律|依律|依制|律制|条例|格目|论处|朝廷|国法|祖宗家法|凡[^。]{0,12}者|违者/g;
const ACTION_WORDS = /[他她]\s*(把|抬|低|伸|转|站|坐|蹲|走|跑|指|摸|递|抓|按|推|拉|停|看|问|说|笑|扯|捏|夹|描|抄)/;

export function scanExposition(text, { minLen = 40, minLawHits = 2 } = {}) {
  const paras = String(text || '').split(/\r?\n/).map((s, i) => ({ s: s.trim(), line: i + 1 })).filter(p => p.s);
  const hits = [];
  for (const p of paras) {
    if (p.s.length < minLen) continue;
    if (/[「」『』“”"]/.test(p.s)) continue;              // 有人在说话 → 不是旁白
    if (ACTION_WORDS.test(p.s)) continue;                 // 有人在做事 → 不是干讲
    const law = (p.s.match(LAW_WORDS) || []).length;
    if (law >= minLawHits) hits.push({ line: p.line, law, text: p.s.slice(0, 60) });
  }
  return { hits, count: hits.length };
}

// ── 五之前：句式扎堆（说话提示语模具）─────────────────────────────
// 2026-09-20 岳飞 007：指标全绿（字数/段落/对话/省略号/套话都过），读起来却像批量生产。
// 量出来才知道病在哪——46 句对话里有 30 句套的是同一个模具：
//     「动作 + 四字神态。他/她 + X 声道：」
//     马荣从鼻子里挤出一声冷哼，满眼蔑视。他寒声道：…
//     姚氏死死护在门前，毫无惧色。她高声质问道：…
//     一名弓手用刀鞘推开老汉的肩膀。他嘴里恶狠狠骂道：…
// 对照：001–006 这个模具出现 0–1 次，占比 0%；007 占到 65%。
// 书内 CLAUDE.md 早写着「同一种句式不许扎堆」，但那是说给人听的，没人量它就守不住。
// 【为什么不能只看总数】一章里出现三五次很正常，说话总得有提示语；
// 病的是它【占掉了大部分对话】——所以判据是占比，不是次数。
const SAID_TAG = /[他她][^。！？\n]{0,8}(道|问|喝|骂|叫|答|禀|宣|说)[：:]/g;
const MOOD_TAG = /[，,](满[脸眼身][^\s。，]{1,3}|神色[^\s。，]{1,3}|语调[^\s。，]{1,3}|语气[^\s。，]{1,4}|眼中[^\s。，]{1,4})[。，]/g;

export function scanStereotype(text, { maxRatio = 0.3, maxMood = 6 } = {}) {
  const t = String(text || '');
  const said = (t.match(SAID_TAG) || []).length;
  const mood = (t.match(MOOD_TAG) || []).length;
  const dialogues = Math.round((t.match(/[“”]/g) || []).length / 2);
  const ratio = dialogues ? said / dialogues : 0;
  const problems = [];
  if (dialogues >= 8 && ratio > maxRatio) problems.push(`${dialogues} 句对话里有 ${said} 句套「他X声道：」的模具（${Math.round(ratio * 100)}%，上限 ${Math.round(maxRatio * 100)}%）`);
  if (mood > maxMood) problems.push(`四字神态后缀 ${mood} 处（满脸X／神色X／语调X，上限 ${maxMood}）`);
  return { said, mood, dialogues, ratio: +ratio.toFixed(2), problems, ok: problems.length === 0 };
}

// ── 六、节奏规整度（burstiness）──────────────────────────────────
// 2026-09-20 加。触发它的是一篇讲番茄 AI 检测的文章，里面提到平台查三层：
//   词频与句式习惯 / **段落节奏是否过于规整** / 长篇前后设定是否矛盾。
// 前后两层我们已经有闸，中间这层是个洞——而一量才发现，洞里正躺着最严重的问题：
//
//   章        段长CV   单句段%   长句(>25字)%   执笔
//   001–003   0.92–0.98  57–63%    30–36%      人
//   005–007   0.12–0.23   1–8%      9–13%      引擎
//
// 引擎写的章，段落长度几乎完全均匀、单句段绝迹、长句只有人写的三分之一——每段都是两句、
// 长短差不多，读起来是节拍器。而这些章的字数/字每段/短段占比/对话占比【全是绿的】。
// 这就是 AI 检测里说的 burstiness（突发性）：人写东西长短不均，机器写得匀。
// 书内 CLAUDE.md 早写着"每隔几段必须有一个二十五字以上的长句把节奏拉开"，
// 但那是说给人听的——没人量它就守不住。
//
// 三条判据（阈值取自人写的 001–003 与引擎写的 005–007 之间那道明显的沟）：
//   段长变异系数 ≥0.5｜**句长变异系数 ≥0.55**｜长句占比 ≥20%
//
// ⚠️【"单句成段占比"是一条错的判据，别再加回来】第一版用过它（下限 15%），
// 结果拿它去指导重排，机械地把段末短句一律拆成独立段——改出来是【逐句换行】，
// 正是 deslop.mjs 专治的那个病。指标绿了，读起来比原稿还差。
// 错在哪：人写的 001 单句成段占 63%，但那里头多是【一个三五十字的长句独立成段】，
// 不是把短句拆开。"单句段"既可能来自长句独立，也可能来自逐句换行，它分不开这两者。
// 真正把人和机器分开的是【句长的变异系数】——人写的句子有长有短（CV 0.63–0.69），
// 机器写的句句差不多长（CV 0.35–0.42）。这个量骗不过去，也不会奖励逐句换行。
const hzCount = (s) => (String(s).match(/[一-鿿]/g) || []).length;
const cvOf = (arr) => {
  if (!arr.length) return 0;
  const m = arr.reduce((a, b) => a + b, 0) / arr.length;
  if (!m) return 0;
  return Math.sqrt(arr.reduce((s, x) => s + (x - m) ** 2, 0) / arr.length) / m;
};

// ⚠️【句长 CV 的下限必须随对话密度浮动】2026-09-20 实测四章，这是一条干净的负相关：
//     003 对话段  0% → 句长CV 0.69
//     006 对话段 31% → 句长CV 0.67
//     004 对话段 40% → 句长CV 0.59
//     005 对话段 52% → 句长CV 0.53
// 原因很实在：一句台词天生就是十到二十五个字，不像叙述能从三个字伸到六十个字。
// 对话越多，句长的自由度越小，CV 必然被压下来。
// 拿叙述章的尺子去量对峙戏，量出来的"不合格"是尺子的问题——这个错今天已经犯了三次
// （前两次是"对话占比 <35%"和"平均段长 ≥28"），所以这里直接把分档写进代码。
// ⚠️【每条标准都必须有上限，不能只给下限】这是今天撞了五次的同一个模式：
//   给模型"对话要够" → 它写到 46%；"平均段长 ≥28" → 它写到 84 字一段；
//   "要有单句成段" → 它逐句换行；"句长要有起伏" → 它写出 136 字的句子。
//   **给下限，它就冲天花板。** 所以 minLongSent 必须配一个 maxVeryLong。
//   基线：001–007 里 >80 字的句子共 0–1 个／章，>120 字的【一个都没有】；
//   008 一章就有 8 个 >80、5 个 >120（最长 136 字）——手机上读一句 130 字是窒息的。
export function scanRhythm(text, { minParaCV = 0.45, minSentCV = 0.46, minLongSent = 0.18, dialogueHeavy = 0.4, sentCVRelaxed = 0.42, maxVeryLong = 2, veryLongAt = 80, maxStaccato = 4, maxConsecStaccato = 1 } = {}) {
  const t = String(text || '');
  const paras = t.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  if (paras.length < 10) return { problems: [], ok: true, paraCV: 0, sentCV: 0, longSentRatio: 0, dlgRatio: 0, staccatoCount: 0, consecStaccato: 0 };
  const paraCV = cvOf(paras.map(hzCount).filter(n => n > 0));
  const sents = t.split(/[。！？”]/).map(hzCount).filter(n => n > 1);
  const sentCV = cvOf(sents);
  const dlgRatio = paras.filter(p => /[「」『』“”]/.test(p)).length / paras.length;
  // ⚠️【长句占比只算叙述句】跟上面句长 CV 随对话密度浮动是同一个道理，2026-09-26 补。
  // 《崇祯》296 章里 277 章报"长句太少"——一量才知道是尺子的问题：
  //     全书混算  长句 12.6%   ← 报警
  //     只算叙述  长句 18.1%   ← 贴着 20% 的线
  //     只算对白  长句  8.6%（均句长 12，短句占 53%）
  // 该书对白段占 56.5%，把台词掺进来，等于拿"人说话短"去判叙述"长句不够"。
  // 台词天生十到二十五字，它压低的是【对白的】长句比例，不是叙述的节奏问题。
  // 叙述句不足 10 句时（对白极密的对峙章）退回混算，免得样本太小反而抖。
  const narrParas = paras.filter(p => !/[「」『』“”]/.test(p));
  const narrSents = narrParas.join('\n')
    .split(/[。！？…]/).map(hzCount).filter(n => n > 1);
  const longPool = narrSents.length >= 10 ? narrSents : sents;
  const longOnNarr = narrSents.length >= 10;
  const longSentRatio = longPool.length ? longPool.filter(n => n > 25).length / longPool.length : 0;
  const heavy = dlgRatio >= dialogueHeavy;
  const sentFloor = heavy ? sentCVRelaxed : minSentCV;

  // ⚠️【防二字蹦词碎句（电报腔）】2026-10-21 补。
  // 给模型规定「均句长 ≤ 22」之后，它会走另一条捷径：把好端端的一句连贯动作硬剁成
  // 「她冷笑。拔塞。轻嗅。」「心虚。」「毒如蛇蝎。」这种两字一逗、两字一句的碎词。
  // 均句长是降下来了，但读起来像发电报，是典型的新型 AI 破绽。
  // 判据：只看叙述段（对白里喊一声「慢着。」「胡说。」是正常说话），统计恰好 2 个汉字的独立短句总数，
  // 以及同一段里连续两个二字短句（如「拔塞。轻嗅。」）的次数。
  let staccatoCount = 0;
  let consecStaccato = 0;
  const staccatoSamples = [];
  for (const p of narrParas) {
    const rawSents = p.split(/[。！？…]+/).map(x => x.trim()).filter(Boolean);
    let prevIsTwo = false;
    for (let i = 0; i < rawSents.length; i++) {
      const s = rawSents[i];
      // 只算整句就是两个汉字（不含逗号分号子句）的独立碎句
      const isTwo = !/[，、；：]/.test(s) && hzCount(s) === 2;
      if (isTwo) {
        staccatoCount++;
        if (prevIsTwo) {
          consecStaccato++;
          if (staccatoSamples.length < 3) staccatoSamples.unshift(`${rawSents[i - 1]}。${s}。`);
        } else if (staccatoSamples.length < 3) {
          staccatoSamples.push(`${s}。`);
        }
      }
      prevIsTwo = isTwo;
    }
  }

  const problems = [];
  const pct = (x) => Math.round(x * 100) + '%';
  if (paraCV < minParaCV) problems.push(`段落长度过于均匀（变异系数 ${paraCV.toFixed(2)}，下限 ${minParaCV}）——每段都差不多长，读起来像节拍器`);
  if (sentCV < sentFloor) problems.push(`句子长度过于均匀（变异系数 ${sentCV.toFixed(2)}，下限 ${sentFloor}${heavy ? '，本章对话占 ' + pct(dlgRatio) + ' 已按对话密集章放宽' : ''}）——句句一般长，这是机器写作最硬的指纹`);
  if (longSentRatio < minLongSent) problems.push(`长句太少（${longOnNarr ? '叙述句里' : ''}>25字的句子只占 ${pct(longSentRatio)}，下限 ${pct(minLongSent)}）——缺少把节奏拉开的长句`);
  const veryLong = sents.filter(n => n > veryLongAt).length;
  if (veryLong > maxVeryLong) problems.push(`句子拉得过头：${veryLong} 句超过 ${veryLongAt} 字（上限 ${maxVeryLong} 句，最长 ${Math.max(...sents)} 字）——手机上读一句上百字是窒息的`);
  if (consecStaccato >= maxConsecStaccato || staccatoCount > maxStaccato) {
    const sampleStr = staccatoSamples.slice(0, 3).map(x => `「${x}」`).join('、');
    problems.push(`句子切得太碎：叙述段出现 ${staccatoCount} 处二字短句${consecStaccato ? `（含连续二字蹦词 ${consecStaccato} 处：${sampleStr}）` : `（上限 ${maxStaccato} 处：${sampleStr}）`}——别为压均句长把连贯动作剁成电报腔，用逗号并回流水句`);
  }
  return { veryLong, staccatoCount, consecStaccato, paraCV: +paraCV.toFixed(2), sentCV: +sentCV.toFixed(2), longSentRatio: +longSentRatio.toFixed(2), longOnNarr, dlgRatio: +dlgRatio.toFixed(2), problems, ok: problems.length === 0 };
}

// ── 五、从台账里取【已登记专名】────────────────────────────────────
// 台账「人物现状」段里用 **粗体** 标着每个人的名字。事实卡列了谁，引擎就守住谁；
// 没列的它就自由发挥——006 把里正写成"张保"，正因为我的核对表里漏了王荣。
// 所以专名表必须【从台账自动长出来】，而不是我每次手写一份。
export function namesFromLedger(ledgerText) {
  const snap = String(ledgerText || '').split('LEDGER_HISTORY_BELOW')[0];
  const out = new Set();
  const take = (raw) => {
    const cleaned = String(raw)
      .replace(/（[^）]*）|\([^)]*\)/g, '')   // 去掉「岳和（父）」「刘协（汉献帝）」里的括注
      .replace(/\*\*/g, '')
      .replace(/[：:。.]/g, '');
    // 一条里可能并列几个人：「- 张辽、马超：各领精骑两翼」
    for (const part of cleaned.split(/[、,，\/]/)) {
      const n = part.trim();
      // 只要像名字的：2–6 字、不含空格、不是整句话
      if (n && n.length >= 2 && n.length <= 6 && !/[的了是在和与把被]/.test(n)) out.add(n);
    }
  };
  for (const m of snap.matchAll(/\*\*([^*]{1,12})\*\*/g)) take(m[1]);

  // 【为什么还要认「- 吕布：」这种写法】2026-09-23 拿这道闸去查《重生三国，我吕布杀出一片天》，
  // 开头印的是「专名表 0 个」——113 章的书一个人名都没长出来，钩子闸整本空转。
  // 根因：上面只认粗体，而这本的台账人物现状写的是「- 吕布：以车骑将军…」，没有星号。
  // 本机十本书里有三本是这个写法（吕布 / 大乾女帝 / 重生美利坚），即三本书的钩子闸一直是哑的。
  // 只在【人物现状】那一节里认这种写法：别的节（未回收伏笔 / 欠债与承诺）条目开头是事件不是人名。
  const lines = snap.split(/\r?\n/);
  let inChars = false;
  for (const line of lines) {
    const h = /^#{2,6}\s*(.+)$/.exec(line);
    if (h) { inChars = /人物/.test(h[1]); continue; }
    if (!inChars) continue;
    const item = /^\s*[-*+]\s*(.+?)[：:]/.exec(line);
    if (item) take(item[1]);
  }
  return [...out];
}

// ── 汇总：跑一章的全部闸 ────────────────────────────────────────────
// ⚠️【钩子闸只适合单线叙事，多线书要关掉】
// 实测：岳飞新书前期是单线（一个案子一路查下去），它准确抓到了 004→005 那一夜的断裂；
// 而《崇祯》是多线（朱由检、李若琏、白缨几条线交替推进），上一章结尾提到崔安、
// 下一章切到另一条线，是正常手法不是断裂——它在那本书上报了 21 章，几乎全是误报。
// 所以多线书在 gate.json 里设 hookOff:true。
// ── 语域闸（口语度）──────────────────────────────────────────────
//
// 这一道是【实测数据逼出来的】，不是我拍脑袋加的。2026-09-23 拿《岳飞》卷01 的样本
// 去腾讯朱雀 AI 检测跑了一组对照，结果是：
//
//   版本                        人类率   口语/千字  均句长  句长CV
//   001 原版（书面文学腔）        0%        0       25.9   0.633
//   006（agy 写的）              0%        1.3     19.4   0.767
//   001 只换词（句读段落全不动）  33.79%    19.3     26.2   0.634
//   001 全面重写                 75.11%    27.5     20.7   0.797
//
// 三条结论，每一条都推翻了我们之前的假设：
//
//  ① **句长CV 不是主因。** 006 的 CV 是 0.767，比原版 001 的 0.633 还高、直逼重写版，
//     可它是最差的样本（0% 人类率，57% 被判定为 AI）。下面那道 scanRhythm 量的东西
//     在 AI 味这件事上【基本无效】——它能治"读起来单调"，治不了"像机器写的"。
//  ② **真正的变量是口语密度。** 口语标记低于 5/千字的样本，人类率一律是 0。
//     只把词换成口语（一个字的句读都没动），人类率就从 0 跳到 33.79%。
//  ③ **光换词不够。** 只换词那版均句长仍是 26.2、CV 仍是 0.634，只拿到"弱人类创作"。
//     再把句子放短、把结构放松、允许写几句没有信息功能的闲话，才到 75.11%"强人类创作"。
//
// 所以这道闸量两样：口语标记密度 + 均句长。两样都不达标才叫失守。
//
// ⚠️ 这不是"写差一点去骗检测器"。那句被加进去的闲话——「他娘天不亮烙的，烙糊了一块，
// 他没说」——没有情节功能，却让人物立起来了（他知道娘辛苦，所以不说）。
// 我们之前那个"每一句都在做功"的精准文学腔，既是 AI 指纹，也是番茄读者的门槛。

// 北方官话口语/语气标记。岳飞那本背景是相州汤阴（豫北，近河北），用这一路的词。
// 换书换背景时【连这张表一起换】——吴语背景的书堆北方词，是另一种假。
export const ORAL_MARKERS = [
  // 方位·指代
  '上头', '里头', '后头', '外头', '这会儿', '那会儿', '这地方', '这号', '那号',
  // 人称·计数
  '自个儿', '俩', '仨', '统共', '拢共',
  // 动作·状态（北方官话里替代书面词的那些）
  '出溜', '杵着', '瞧', '搁', '寻思', '合计', '蔫', '攥', '拎',
  // 语气·转折
  '末了', '头一个', '一溜', '没准', '保不齐', '指不定', '横竖', '左不过',
  '偏生', '愣是', '生生', '硬是', '索性', '干脆',
  // 评价·否定
  '犯不上', '值当', '架不住', '禁不住', '不中用', '顶用', '不作数', '就算完',
  // 名物
  '家什', '囫囵', '味儿', '婆娘', '浑家', '后生', '娃子',
  // 时间
  '半晌', '老半天', '一气儿', '打哪', '赶明儿',
  // 疑问·句末
  '啥', '咋', '那就是说', '这就是说', '挺[久好多大远快慢]',
  '跟[^，。！？]{1,8}似的', '[^一-鿿]呢。', '了吧', '这么着', '那么着',
];

// 公文定式词。只用来把「引述的公文」从口语度统计里摘出去（见 scanRegister 里的公文豁免）。
// 宁可漏判也不能误判：不收「小人」「老大人」这类对白里也会出现的称谓——
// 试过一次，010 一章半数对话被误判成公文，占比冲到 32%。
// 跟口语表一样按书的背景走（见 ORAL_MARKER_SETS 里的 docFormula）。
const DOC_FORMULA_SONG = /验状|验骨|格目|尸格|供状|原供|榜文|大榜|批复|批回|抄录|骨陷|自后猛扑|坚木|依律|晓谕|钧令|申状|架阁|公条|画押|秋后处决|录问|别勘/;
// ⚠️ 汉末这张【没有跑过数据】，是照着宋代那张的思路拟的：收公文体裁名与定式词。
// 用它下结论之前先拿两三章验一遍误判率，别直接信。
const DOC_FORMULA_SANGUO = /表曰|奏曰|檄曰|诏曰|敕曰|策曰|上表|奏章|露布|符节|印绶|诏书|明诏|矫诏|军令状|军法从事|按律|有司/;

// 汉末三国口语标记（半文半白）。
//
// 【为什么非得另起一张表】2026-09-23 拿上面那张豫北表去量《重生三国，我吕布杀出一片天》，
// 113 章全判"整章书面腔"，63 章是 0/千字。数值没错，可结论没法用：
// 汉末的人不说"自个儿""啥""咋"，往三国书里堆这些词是另一种假，不是修好。
//
// 【表是怎么定的】拿 37 万字全书去探底，结果比任何理论都直白——
// 半文半白的口语骨架【整根缺失】：甚么 / 怎地 / 怎的 / 晓得 / 省得 / 寻思 / 也罢 /
// 这厮 这八个词，全书 0 次。用到的只有咱们(42) 某家(39) 后头(46)，各自 0.1/千字。
// 所以这张表收的就是这一路词：演义、水浒那种「人物嘴里说得出口」的白话，
// 而不是「尔等」「岂敢」这种写在奏章上的文言——后者这本书满篇都是，它正是病灶。
//
// 【避坑】单字词一律不收或加约束，否则书面词会被算成口语：
//   便（便宜从事）、且（况且）、某（某种）、罢（罢免）、休（休整）、莫（莫名）、
//   厮（厮杀，三国书里满篇都是）、搁（搁置）、鸟（真的鸟）。
//
// 【下面每一条带 (?<!…) 的，都是拿 37 万字全书验出来的误伤，删约束前先看例句】
//   一发   → 千钧「一发」，全是它，直接踢掉
//   端的   → 「粥是我叫端的」「好端端的」
//   似的   → 「相似的地方」
//   他娘的 → 「缩在娘的怀里」「拖他娘的兵」——是母亲不是骂人
//   攥     → 38 次全是旁白「攥紧」。一个词占掉总量三分之一，而旁白动词恰恰是
//            这道闸【不该给分】的东西：它量的是人物嘴里的口语，不是叙述腔。踢掉。
//   咱/咱们 → 不加约束会重复计数（「咱们」被数两次）
export const ORAL_MARKERS_SANGUO = [
  // 自称与称谓——口语的那一路
  '俺', '咱们', '咱(?!们)', '某家', '老子', '这厮', '那厮', '竖子', '匹夫', '鼠辈', '黄口小儿',
  // 疑问与语气
  '甚么', '作甚', '做甚', '是甚', '怎地', '怎的', '怎生', '难不成', '莫不是',
  '也罢', '罢了', '便罢', '就是了', '便是了', '不成[？?！!]', '(?<![什怎那这甚])么[？?]',
  // 否定与劝止
  '莫要', '休要', '休得', '不济', '不中用', '不打紧', '犯不着', '用不着', '值当', '省得', '免得',
  // 白话副词
  '索性', '偏生', '平白', '委实', '(?<![叫端])端的', '兀自', '好生', '生怕', '眼下', '只顾', '横竖', '当真',
  // 方位与杂词（跨时代通用口语）
  '里头', '外头', '上头', '后头', '底下', '没准', '末了', '打哪', '一溜', '这地方',
  // 动词口语
  '晓得', '寻思', '打量', '瞧', '瞅', '拾掇', '撒手', '拎',
  // 感叹与军中粗口
  '呸', '他娘的(?![兵卒军民怀手身])', '直娘贼', '撮鸟', '鸟人',
  // 结构与句尾
  '跟[^，。！？]{1,8}似的', '(?<![相类近])似的', '[^作了休罢]罢[。！]',
];

// 口语表按书背景切换。gate.json 里写 `"oralSet": "汉末三国"`，
// 或者直接写 `"oralMarkers": ["…"]` 自带一张表（自带的优先）。
//
// ⚠️【两组阈值的分量不一样，别混着读】
// 「北方官话」那组的 5 / 20 是 2026-09-23 拿四个样本去腾讯朱雀实测标定出来的（见上面那张表）。
// 「汉末三国」这组【没有实测数据】——这个题材的口语密度上限本来就低于现代白话，
// 硬套 20/千字 是逼着书往假里写。这里的 3 / 12 是暂定值，唯一依据是全书探底的分布，
// 【用它下结论之前，请先拿两三章去朱雀跑一次再把数定死】。跑之前它只配当相对指标：
// 比的是"这一章比全书中位数差多少"，不是"够不够 12"。
//
// display / examples 是【给写作模板用的】：src/skill.mjs 把它们渲进 AGENTS.md/CLAUDE.md，
// 也就是 agy/codex/claude 真正读到的规范。放在这里是为了不让两边漂开——
// 闸换了表而模型没换，这本书只会被一直判红而永远改不动。
export const ORAL_MARKER_SETS = {
  '北方官话': {
    markers: ORAL_MARKERS, hardFloor: 5, minPerK: 20, calibrated: '2026-09-23 朱雀四样本',
    docFormula: DOC_FORMULA_SONG,
    display: '', examples: [],   // 空 = 用模板里原有那一段（豫北是默认，措辞已被 register-standard 测试钉死）
  },
  '汉末三国': {
    markers: ORAL_MARKERS_SANGUO, hardFloor: 3, minPerK: 12, calibrated: false,
    docFormula: DOC_FORMULA_SANGUO,
    display: '俺、咱们、某家、这厮、那厮、竖子、匹夫、甚么、作甚、怎地、怎的、怎生、难不成、'
      + '也罢、罢了、就是了、莫要、休要、不济、不打紧、犯不着、省得、免得、索性、偏生、委实、'
      + '兀自、好生、眼下、只顾、横竖、当真、里头、外头、后头、底下、没准、末了、晓得、寻思、'
      + '打量、瞧、瞅、拾掇、撒手、拎、呸、……么？、不成？',
    examples: [
      '「你可知罪？」→「你晓得自己犯了甚么事么？」',
      '「此人不足为惧。」→「这厮不济事，怕他作甚。」',
      '「我并未见过他。」→「某家压根没见过这人。」',
      '「不必多言，依计行事。」→「莫要多说，照着办就是了。」',
    ],
  },
};
export const DEFAULT_ORAL_SET = '北方官话';

export function scanRegister(text, { minPerK, maxMeanSent = 22, hardFloor, markers, oralSet, maxShare = 0.22, maxDocRatio = 0.25 } = {}) {
  const t = String(text || '');
  const set = ORAL_MARKER_SETS[oralSet] || ORAL_MARKER_SETS[DEFAULT_ORAL_SET];
  const table = markers && markers.length ? markers : set.markers;
  const floor = hardFloor ?? set.hardFloor;
  const pass = minPerK ?? set.minPerK;
  const chars = (t.match(/[一-鿿]/g) || []).length || 1;
  let hits = 0;
  const found = [];
  const byWord = [];
  for (const w of table) {
    const m = t.match(new RegExp(w, 'g'));
    if (m) {
      hits += m.length;
      byWord.push([w, m.length]);
      found.push(w.replace(/[^[^]]+][^ ]*/, '…') + '×' + m.length);
    }
  }
  const perK = +(hits / chars * 1000).toFixed(1);
  const sents = t.split(/[。！？…\n]+/).map(x => x.trim()).filter(Boolean);
  const meanSent = sents.length ? +(sents.reduce((a, b) => a + b.length, 0) / sents.length).toFixed(1) : 0;
  byWord.sort((a, b) => b[1] - a[1]);
  const top = byWord[0] || ['', 0];
  const share = hits ? +(top[1] / hits).toFixed(3) : 0;
  // 【公文豁免】2026-09-24 加。008 公堂章全章只有 19.5，往上推就得去改一份宋代验状的措辞——那是错的。
  // 逐章量了一遍：15 章里公文占比 0%–24% 的有 14 章，只有 008 到了 34%，它的叙述部分是 23.6，本身过线。
  // 所以按「叙述口语度」判，而不是按整章。判别只认公文定式词（验状/格目/供状/榜文/骨陷…），
  // 不认「小人」「老大人」——那些对白里也有，会把半章对话误判成公文（010 试过，误判到 32%）。
  const lines = t.split(/\n+/).map((x) => x.trim()).filter(Boolean);
  const docFormula = set.docFormula || DOC_FORMULA_SONG;
  const docLines = lines.filter((x) => docFormula.test(x));
  const docChars = docLines.join('').length;
  const allChars = lines.join('').length || 1;
  const docRatio = +(docChars / allChars).toFixed(3);
  const narr = lines.filter((x) => !docFormula.test(x)).join('\n');
  const narrChars = (narr.match(/[一-鿿]/g) || []).length || 1;
  let narrHits = 0;
  for (const w of table) narrHits += (narr.match(new RegExp(w, 'g')) || []).length;
  const narrPerK = +(narrHits / narrChars * 1000).toFixed(1);

  const problems = [];
  // 未标定的表不许把话说得像实测过一样——报出来的口气也要跟着降级
  const why = set.calibrated
    ? `实测低于 ${floor} 的样本人类率一律为 0，整章是书面腔`
    : `低于暂定值 ${floor}；${oralSet || DEFAULT_ORAL_SET}表未经朱雀标定`;
  // 公文多、而剥掉公文之后叙述本身达标 → 放行（见上面那段注释）
  const docExempt = docRatio > maxDocRatio && narrPerK >= pass;
  if (perK < floor) problems.push(`口语标记只有 ${perK}/千字（${why}）`);
  else if (perK < pass && !docExempt) {
    const tail = docRatio > maxDocRatio
      ? `；本章公文占 ${Math.round(docRatio * 100)}%，剥掉公文后叙述也只有 ${narrPerK}/千字，是叙述本身不够口语`
      : '';
    const basis = set.calibrated ? '只换词那版 19.3 也才拿到"弱人类创作"' : '暂定值，未经朱雀标定';
    problems.push(`口语标记 ${perK}/千字，低于 ${pass}（${basis}）${tail}`);
  }
  if (meanSent > maxMeanSent) problems.push(`均句长 ${meanSent} 字，超过 ${maxMeanSent}（句子太长是书面腔的另一半）`);
  // 【分散度】2026-09-24 加：番茄签约被拒，责编原话「"自个儿""杵""瞧"到处出现……一看就是批量替换的痕迹」。
  // 查下来「里头」一个词占了全书口语标记的三分之一，011 一章 9.5/千字。
  // 根因是词表太窄——要顶到 20/千字只能反复用同几个词，闸自己逼出了口癖。
  // 所以密度和分散度必须一起管：单个词不得超过全部标记的 22%。
  if (hits >= 20 && share > maxShare) {
    problems.push(`「${top[0]}」一个词占了全部口语标记的 ${Math.round(share * 100)}%（${top[1]}/${hits}，上限 ${Math.round(maxShare * 100)}%）——堆同一个词是另一种机械感，换着说`);
  }
  return {
    perK, hits, meanSent, topWord: top[0], topShare: share,
    docRatio, narrPerK, docExempt,
    found: found.slice(0, 20), problems, ok: problems.length === 0,
    oralSet: oralSet || DEFAULT_ORAL_SET, calibrated: set.calibrated,
  };
}

export function scanAiFormatTraces(text) {
  const t = String(text || '');
  const stars = (t.match(/[*＊]+/g) || []).length;
  const endTags = (t.match(/^\s*[（(【［\-—]*\s*(本章完|全章完|本集完|未完待续)\s*[）)】］\-—。！!]*\s*$/gm) || []).length;
  const mdHeadings = (t.match(/^\s*#{1,6}\s+/gm) || []).length;
  const problems = [];
  if (stars) problems.push(`正文残留 * 号 ${stars} 处（Markdown 加粗/斜体痕迹，小说纯文本严禁出现 * 号）`);
  if (endTags) problems.push(`正文残留「（本章完）」等章尾套壳 ${endTags} 处`);
  if (mdHeadings) problems.push(`正文残留 Markdown # 标题符 ${mdHeadings} 处`);
  return { stars, endTags, mdHeadings, problems, ok: problems.length === 0 };
}

// ── 七、番茄官方防低质红线闸（对齐 2026 年 10–11 月低质治理公告与官方课堂） ─────────
// 规则来源：src/fanqie_rules.mjs 定期同步的番茄《低质治理公告》与《投稿前必查/必看》系列。
// 遵循「卡密度、防误伤」原则：只在命中明确机械/AI 阈值时判 bad，轻微倾向放 notes。
export function scanFanqieRedlines(text, {
  maxNotBut = 3,
  maxEmDash = 5,
  maxBareDialogueRun = 5,
  maxParamListRun = 4,
  maxAnaphoraRun = 3,
} = {}) {
  const t = String(text || '').replace(/\r\n/g, '\n');
  const lines = t.split('\n').map(s => s.trim()).filter(Boolean);
  const problems = [];
  const notes = [];

  // 1) 「不是……而是…… / 不是……是……」固定关联词高频复读
  const notButHits = t.match(/不是[^，。！？\n]{1,18}[，,]?\s*(?:而是|是)[^，。！？\n]{1,22}/g) || [];
  if (notButHits.length > maxNotBut) {
    problems.push(`固定关联词「不是…而是/是…」单章出现 ${notButHits.length} 处（上限 ${maxNotBut}，番茄 10 月治理重点打击的句式呆板指纹）`);
  } else if (notButHits.length === maxNotBut) {
    notes.push(`「不是…而是/是…」已达 ${notButHits.length} 处，注意控制密度`);
  }

  // 2) 破折号「——」滥用
  const emDashCount = (t.match(/——/g) || []).length;
  if (emDashCount > maxEmDash) {
    problems.push(`破折号「——」滥用 ${emDashCount} 处（上限 ${maxEmDash}，普通停顿请换回逗号或句号）`);
  }

  // 3) 非法装饰符号（△★♥♛√ 等）
  const decorHits = t.match(/[△★♥♛√◆●▲■☆♡♦♣♠✦✧]/g) || [];
  if (decorHits.length > 0) {
    problems.push(`正文含非常规装饰符号 ${decorHits.length} 处（${[...new Set(decorHits)].slice(0, 5).join(' ')}，番茄排版规范禁用）`);
  }

  // 4) 光秃秃短对话乒乓堆砌（连续 N 段纯台词无任何动作/神态/场景穿插）
  let maxDlgRun = 0, curDlgRun = 0;
  for (const l of lines) {
    const isBareShortDlg = /^[“「『"][^”」』"]{1,26}[”」』"]$/.test(l);
    if (isBareShortDlg) {
      curDlgRun++;
      if (curDlgRun > maxDlgRun) maxDlgRun = curDlgRun;
    } else {
      curDlgRun = 0;
    }
  }
  if (maxDlgRun >= maxBareDialogueRun) {
    problems.push(`纯台词短对话连续堆砌 ${maxDlgRun} 段（上限 ${maxBareDialogueRun - 1}，缺少动作、神态与场景穿插）`);
  }

  // 5) 参数清单式工整罗列（连续 N 行「项名：数值」，排除系统面板【】）
  let maxParamRun = 0, curParamRun = 0;
  for (const l of lines) {
    const isParamLine = /^[\u4e00-\u9fff]{2,6}[：:][^\n]{1,36}$/.test(l) && !/[“”「」『』【】]/.test(l);
    if (isParamLine) {
      curParamRun++;
      if (curParamRun > maxParamRun) maxParamRun = curParamRun;
    } else {
      curParamRun = 0;
    }
  }
  if (maxParamRun >= maxParamListRun) {
    problems.push(`参数清单式工整罗列连续 ${maxParamRun} 行（请将设定拆进人物动作与对话，避免说明书体）`);
  }

  // 6) 连续三段及以上同句首排比（如「一方身穿……」「有创造……」连排）
  let maxStemRun = 1, curStemRun = 1, prevStem = '', badStem = '';
  for (const l of lines) {
    if (/^[“「『"【]/.test(l)) { curStemRun = 1; prevStem = ''; continue; }
    const stem = (l.match(/^[\u4e00-\u9fff]{3}/) || [''])[0];
    if (stem && stem === prevStem) {
      curStemRun++;
      if (curStemRun > maxStemRun) { maxStemRun = curStemRun; badStem = stem; }
    } else {
      curStemRun = 1;
      prevStem = stem;
    }
  }
  if (maxStemRun >= maxAnaphoraRun) {
    problems.push(`连续 ${maxStemRun} 段同句首排比（「${badStem}…」，番茄官方要求连续三段及以上排比直接删改）`);
  }

  // 7) 乱分章：章节末尾在逗号/分号/冒号/破折号处半句截断
  const lastLine = lines[lines.length - 1] || '';
  const brokenEnding = /[，、；：—]$/.test(lastLine);
  if (brokenEnding) {
    problems.push(`章末疑似半句截断（结尾字符为「${lastLine.slice(-2)}」，番茄排版规范禁止强行乱分章）`);
  }

  // 8) 章尾无意义上帝视角哲理升华与预告片/预言话术（V2.6 硬闸）
  const tailLines = lines.slice(-4).join('\n');
  const tail = tailLines.length >= 260 ? tailLines : t.slice(-260);
  const moralHit = tail.match(/强者之路注定|或许这就是命运的磨砺|在这个弱肉强食的世界[，,]力量才是唯一的真理|成长[则就]意味着必须舍弃|命运的齿轮[悄然开始]*转动/);
  if (moralHit) {
    problems.push(`章尾出现无意义哲理升华（「${moralHit[0]}」，请改用具体动作或悬念钩子收束）`);
  }
  const propheticTail = tailLines.match(/(?:这出|今天这出|今晚这出|明天这出|明晚这出|今日这出|明日这出)?(?:大戏|好戏|重头戏)(?:[^。！？\n]{0,16}(?:才刚|刚要|才要|开场|开锣|开演|盯着|要看|上场))|还有一?场(?:大戏|好戏|硬仗|风波|厮杀)|才刚(?:刚)?要?开场|盯着台上[^。！？\n]{0,16}盯着台下|隐隐觉得[^。！？\n]{0,36}(?:不省心|不太平|不对劲|要出事|难熬|睡不安稳)|怕是要闹(?:大动静|出大事)|怕是要见血了|怕是已经出大事了|直奔下一场|山雨欲来的凉意|三更天越来越近了|藏不了几个时辰|即将迎来[^。！？\n]{0,12}(?:血浪|风暴|巨变|腥风血雨)/);
  if (propheticTail) {
    problems.push(`章尾出现预言/预告片报幕腔（「${propheticTail[0]}」，禁止角色或旁白提前剧透「大戏开场/今晚不省心」，请改用具象动作、实景异常或短促实务指令收尾）`);
  }
  const propheticNarr = t.match(/谁也(?:没|未曾|想不|料不)[到料](?:[^。！？\n]{0,28}(?:风暴|大局|暗潮|杀机|变故|惊变))|正有一(?:盏|把|张|股)[^。！？\n]{0,24}(?:等着入夜|等着他|悄然逼近)/);
  if (propheticNarr) {
    problems.push(`正文出现上帝视角预言剧透（「${propheticNarr[0]}」，请严格守住角色信息边界）`);
  }

  // 9) 假精确比喻（如「弧度为2mm的微笑」等典型 AI 怪异精确度）
  const fakePrecision = t.match(/弧度[为有约]?\d+(?:\.\d+)?\s*(?:mm|毫米|度)的(?:微)?笑/);
  if (fakePrecision) {
    problems.push(`描写用力过猛/假精确比喻（「${fakePrecision[0]}」，请换用自然具体神态）`);
  }

  // 10) V2.7/V2.8.1 抗外部 AI 检测器三项实测硬闸（舞台提示腔 / 三连定语点名 / 夹心饼干对话过密）
  const stageCliches = t.match(/声音稳得像|语气稳得像|声音稳得叫|嗓音瞬间冷|眉头一拧|眼里透着几分|嘴角浮起|眼里精光|眼底精光|眼中精光|眼里精芒|眼里寒光|眼神锐利|眼神微冷|眼神一厉|眼神一凛|话音未落|话音刚落|话还没落地|屋里一时静得|天边刚泛起|眸光一沉|眸光一亮|声音冷得像|声音冰冷|冷笑一声|脸色刷地|脸唰地|脸色骤变|脸色大变|脸色剧变|目光如电|双目如电|双目冷光如电|声音冷硬|语速干脆利落|语声干脆利落|语调冷硬|神色肃然|满脸不解|嘴角扯出一|眼中闪过|眸中掠过|字字如锤|字字如雷|刷一下|脊梁骨瞬间凉|寒意顺着脊梁|倒吸一口冷气|神色一凛|眼底掠过/g) || [];
  if (stageCliches.length >= 2) {
    problems.push(`V2.8 大模型舞台提示腔过密（${stageCliches.length} 处：${[...new Set(stageCliches)].slice(0, 4).join('/')}，请改用生活动作或省去舞台说明）`);
  }
  const rollcallHits = t.match(/的[\u4e00-\u9fff]{2,5}、[^。！？\n]{2,20}的[\u4e00-\u9fff]{2,5}(?:、|，?以及|和)[^。！？\n]{2,20}的[\u4e00-\u9fff]{2,5}/g) || [];
  if (rollcallHits.length > 0) {
    problems.push(`V2.8 出现三连定语点名排比（${rollcallHits.length} 处，极易触发 AI 检测器标红，请拆成不对称视角描写）`);
  }
  const sandwichDlg = t.match(/“[^”\n]{1,40}”[^“”\n]{3,35}“[^”\n]+”/g) || [];
  if (sandwichDlg.length > 3) {
    notes.push(`V2.8 夹心饼干对话偏多（${sandwichDlg.length} 处，建议压至 ≤2 处，把动作放引号前或后）`);
  }

  // 11) V2.8.1 2026-12-08 番茄《内容创作安全指南》高危红线拦截（宗教侮辱/可复现制毒制酸纵火爆破/刑讯虐伤/血腥猎奇）
  const safetyHits = t.match(/秃驴|贼秃|老秃驴|老贼秃|妖僧|恶僧|河豚肝毒|夹竹桃|绿矾[^。！？\n]{0,18}煎熬|煎熬[^。！？\n]{0,18}绿矾|自焚灭证|一道化作?灰|掏空烛芯|灌满浓松油|火硝[^。！？\n]{0,12}硫磺|硫磺[^。！？\n]{0,12}(?:火硝|硝石)|硝石[^。！？\n]{0,12}硫磺|曼陀罗[^。！？\n]{0,16}猪肝|浓猪油[^。！？\n]{0,20}(?:酱肉|骨头|苦味)|泼在[^。！？\n]{0,16}(?:伤口|外布)|刮净皮下脂膜|活人皮|细嫩皮囊|皮质最润|皮肉烧焦|淡粉血纹|淡粉肉色美人|烧红[^。！？\n]{0,6}铁钳|剥皮弯刀|朝堂早从骨子里烂透|空手套走[^。！？\n]{0,14}真金白银|川椒籽[^。！？\n]{0,18}皂角末|断肠草根汁反复熬炼|铜青、硝磺|草乌、闹羊花/g) || [];
  if (safetyHits.length > 0) {
    problems.push(`V2.8.1 触发 2026-12-08 内容安全红线（${safetyHits.length} 处：${[...new Set(safetyHits)].slice(0, 4).join('/')}，必须脱敏虚化或删改）`);
  }

  // 12) V2.8.2 严禁 AI 宏大说书比喻与评论员式假升华（如「像一记响亮的耳光抽在整座汴梁脸上」「像一把重锤敲在心坎」「如遭雷击」「宛如/犹如」「撕碎最后一层遮羞布」）
  const metaphorCliches = t.match(/(?:像|仿佛|如同|宛如|犹如|活像)一[记道把柄盆张股条只头][^。！？\n]{0,14}(?:耳光|巴掌|重锤|响雷|闷雷|惊雷|冰水|直拳|战书|尖锥|利刃|毒针|银亮大道|巨大石棺|红闪电|冷墓|猛虎|猎豹|黑熊|恶兽|毒蛇|夜枭|蝙蝠|白蛇)|狠狠抽在[^。！？\n]{0,14}脸上|比甩了[^。！？\n]{0,10}耳光还狠|如遭(?:重锤|雷击|五雷轰顶)|五雷轰顶|如坠冰窖|如堕冰窖|(?:撕碎|撕开|撕破)[^。！？\n]{0,12}(?:死寂|体面|假面|画皮|遮羞布)|最后一层遮羞布|连遮羞布都|宛如[^。！？\n]{1,18}|犹如[^。！？\n]{1,18}|天生居于万人之上|清冷绝艳|照彻整座|连空气都似凝住|整座(?:东京|汴梁|汴京|大堂|七里庄)[^。！？\n]{0,14}(?:脸上|心坎上|古井|凝住)/g) || [];
  if (metaphorCliches.length > 0) {
    problems.push(`V2.8.2 出现 AI 宏大比喻/说书评论腔（${metaphorCliches.length} 处：${[...new Set(metaphorCliches)].slice(0, 4).join('/')}，请删去油腻比喻与旁白定论，改用具象动作、神态或现场后果）`);
  }

  return {
    notButCount: notButHits.length,
    emDashCount,
    decorCount: decorHits.length,
    maxDlgRun,
    maxParamRun,
    maxStemRun,
    brokenEnding,
    problems,
    notes,
    ok: problems.length === 0,
  };
}

// ── 八、书级文风呼吸闸（toneGate，从 gate.json 读取）───────────────────────────────
// 2026-12-08 加。根因：实测 180 章《武松》与头部爆款（《我在大宋当提刑》《大奉打更人》）对比，
// 只要不锁「>65字无句号串烧句」「均段纯汉字」「短段占比」「古偶播音腔套词」，
// 写到中后期必然悄悄滑回长句播音腔与古偶端着腔。
// 仅在 gate.json 显式配置 toneGate 对象时启用，不影响旧书与既有测试。
export const DEFAULT_GUOU_CLICHES = [
  '微微颔首', '眸光如雪', '唇角浮出一丝淡笑', '神色愈发凝重',
  '大喜过望', '瞳孔骤缩', '倒吸一口凉气', '神色平静如水',
  '清冷的眼底', '双眸沉静', '秀气的眉峰', '不怒自威',
  '防风羊角灯', '拉开帷幕', '谁也未曾料到',
];

// 编年体日记腔/天气预报式章首与段首时间戳（严禁「X月X日/九月中旬/次日清晨/是夜二更/子时正刻/转眼步入X月」起手）
const DIARY_OPEN_RE = /^(?:政和[一二三四五六七八九十]+年[正二三四五六七八九十冬腊]月|[^。！？\n]{0,12}[正二三四五六七八九十冬腊]月(?:初[一二三四五六七八九十]|十[一二三四五六七八九]|廿[一二三四五六七八九]|二十[一二三四五六七八九]?|三十)日?(?:清晨|一早|午后|傍晚|深夜|入夜|[子丑寅卯辰巳午未申酉戌亥]时)|[正二三四五六七八九十冬腊]月(?:初[一二三四五六七八九十]|十[一二三四五六七八九]|廿[一二三四五六七八九]|二十[一二三四五六七八九]?|三十|[上中下]旬)|(?:转眼|不知不觉|一晃|弹指)(?:便|就|已)?(?:步入|到了|过了|又是)?[正二三四五六七八九十冬腊]月|[子丑寅卯辰巳午未申酉戌亥]时(?:正|初|[一二三四]刻|末|刚过|过半)?|(?:是夜|次日|翌日|当夜|次晨|入夜刚过|雨下到[一二三四五]更|午后天色|午后的日头|秋晨的|晨雾还没|细雨下到|一场夜风|夜色深得|盛夏刚过|天彻底黑透))/;
const DIARY_PARA_RE = /^(?:[正二三四五六七八九十冬腊]月(?:初[一二三四五六七八九十]|十[一二三四五六七八九]|廿[一二三四五六七八九]|二十[一二三四五六七八九]?|三十|[上中下]旬)(?:[日晨夜早晚午]|清晨|一早|午后|傍晚|深夜|入夜|五更|[子丑寅卯辰巳午未申酉戌亥]时|，|。)|[子丑寅卯辰巳午未申酉戌亥]时(?:正|初|[一二三四]刻|末|刚过|已过)|(?:是夜|次日|翌日|当夜|次晨)(?:清晨|一早|午后|傍晚|天刚蒙蒙亮|天亮|天光|二更|三更|四更|五更|，)|(?:转眼|不知不觉|一晃)(?:便|就|已)?(?:步入|到了)[正二三四五六七八九十冬腊]月)/;

export function scanToneGate(text, cfg = null) {
  if (!cfg || typeof cfg !== 'object') {
    return { enabled: false, ok: true, problems: [], long65Count: 0, maxSentHz: 0, avgParaHz: 0, shortParaPct: 0, avgSentHz: 0, bangs: 0, dashes: 0, guOuHits: [], diaryHits: [] };
  }
  const t = String(text || '').replace(/\r\n/g, '\n');
  const paras = t.split('\n').map(s => s.trim()).filter(Boolean);
  const paraLens = paras.map(hzCount).filter(n => n > 0);
  const avgParaHz = paraLens.length ? +(paraLens.reduce((a, b) => a + b, 0) / paraLens.length).toFixed(1) : 0;
  const shortParaPct = paraLens.length ? +(paraLens.filter(n => n <= 25).length / paraLens.length * 100).toFixed(1) : 0;

  const rawSents = t.split(/[。！？…\n]+/).map(s => s.trim()).filter(Boolean);
  const sentPairs = rawSents.map(s => ({ text: s, hz: hzCount(s) })).filter(x => x.hz > 0);
  const avgSentHz = sentPairs.length ? +(sentPairs.reduce((a, b) => a + b.hz, 0) / sentPairs.length).toFixed(1) : 0;
  const longAt = cfg.longSentAt ?? 65;
  const longSents = sentPairs.filter(x => x.hz > longAt);
  const maxSentHz = sentPairs.length ? Math.max(...sentPairs.map(x => x.hz)) : 0;

  const bangs = (t.match(/[！!]/g) || []).length;
  const doubleBangs = (t.match(/[！!]{2,}|[？?][！!]|[！!][？?]/g) || []).length;
  const dashes = (t.match(/——/g) || []).length;

  const cliches = Array.isArray(cfg.guOuCliches) && cfg.guOuCliches.length ? cfg.guOuCliches : DEFAULT_GUOU_CLICHES;
  const guOuHits = [];
  for (const w of cliches) {
    if (!w) continue;
    let idx = t.indexOf(w);
    while (idx !== -1) {
      guOuHits.push(w);
      idx = t.indexOf(w, idx + w.length);
    }
  }

  const problems = [];
  if (cfg.maxLong65Sentences != null && longSents.length > cfg.maxLong65Sentences) {
    const sample = longSents[0].text.slice(0, 32);
    problems.push(`超长串烧句（>${longAt}纯汉字无句号）${longSents.length} 句（上限 ${cfg.maxLong65Sentences}，最长 ${maxSentHz} 字，例：「${sample}…」）`);
  }
  if (cfg.maxAvgParaHz != null && paraLens.length >= 5 && avgParaHz > cfg.maxAvgParaHz) {
    problems.push(`均段纯汉字 ${avgParaHz}（上限 ${cfg.maxAvgParaHz}，手机端偏闷请拆段）`);
  }
  if (cfg.minShortParaPct != null && paraLens.length >= 5 && shortParaPct < cfg.minShortParaPct) {
    problems.push(`≤25字短段占比 ${shortParaPct}%（下限 ${cfg.minShortParaPct}%，缺少呼吸感短段）`);
  }
  if (cfg.maxAvgSentHz != null && sentPairs.length >= 5 && avgSentHz > cfg.maxAvgSentHz) {
    problems.push(`均句纯汉字 ${avgSentHz}（上限 ${cfg.maxAvgSentHz}，句子偏长请切短句号）`);
  }
  if (cfg.maxBangsPerChapter != null && bangs > cfg.maxBangsPerChapter) {
    problems.push(`感叹号 ${bangs} 个（上限 ${cfg.maxBangsPerChapter}，请少用感叹号硬吼）`);
  }
  if (doubleBangs > 0) {
    problems.push(`出现叠加惊叹/问叹号（!! / ?!）${doubleBangs} 处`);
  }
  if (cfg.maxDashesPerChapter != null && dashes > cfg.maxDashesPerChapter) {
    problems.push(`破折号「——」${dashes} 处（上限 ${cfg.maxDashesPerChapter}）`);
  }
  if (cfg.maxGuOuCliches != null && guOuHits.length > cfg.maxGuOuCliches) {
    const uniq = [...new Set(guOuHits)].slice(0, 5).join('、');
    problems.push(`古偶/播音腔套词 ${guOuHits.length} 处（上限 ${cfg.maxGuOuCliches}：${uniq}）`);
  }

  const diaryHits = [];
  if (paras.length && DIARY_OPEN_RE.test(paras[0])) {
    diaryHits.push(`L1:${paras[0].slice(0, 14)}`);
  }
  for (let pi = 1; pi < paras.length; pi++) {
    if (DIARY_PARA_RE.test(paras[pi])) {
      diaryHits.push(`P${pi + 1}:${paras[pi].slice(0, 14)}`);
    }
  }
  if (cfg.maxDiaryStamps != null && diaryHits.length > cfg.maxDiaryStamps) {
    problems.push(`编年体日记/天气报时开篇 ${diaryHits.length} 处（上限 ${cfg.maxDiaryStamps}：${diaryHits.slice(0, 4).join('、')}）`);
  }

  return {
    enabled: true,
    ok: problems.length === 0,
    problems,
    long65Count: longSents.length,
    maxSentHz,
    avgParaHz,
    shortParaPct,
    avgSentHz,
    bangs,
    doubleBangs,
    dashes,
    guOuHits,
    diaryHits,
  };
}

export function gateChapter({ text, prevText = '', history = '', names = [], banned = [], slopOff = {}, expoOff = false, hookOff = false, stereoOff = false, rhythmOff = false, registerOff = false, fanqieOff = false, toneGate = null, oralSet, oralMarkers, minPerK, hardFloor, maxShare, minChars = 0, forbidFinale = false } = {}) {
  const slop = scanSlop(text, slopOff);
  const stereo = stereoOff ? { problems: [], ok: true, said: 0, mood: 0, dialogues: 0, ratio: 0 } : scanStereotype(text);
  const rhythm = rhythmOff ? { problems: [], ok: true, paraCV: 0, longSentRatio: 0, oneSentRatio: 0 } : scanRhythm(text);
  // 阈值也要透下去：gate.json 里 oralThresholds 是探底导出的（novel gate --probe-oral），
  // 只传表不传阈值，等于拿自带表配着豫北的 20/千字 用——换了表跟没换一样。
  const register = registerOff ? { problems: [], ok: true, perK: 0, meanSent: 0, hits: 0, found: [] } : scanRegister(text, { oralSet, markers: oralMarkers, minPerK, hardFloor, maxShare });
  const ban = scanBanned(text, banned);
  const expo = expoOff ? { hits: [], count: 0 } : scanExposition(text);
  const hook = (prevText && !hookOff) ? checkHookContinuity(prevText, text, names, { history }) : { raised: [], dropped: [], late: [], ok: true };
  const aiFormat = scanAiFormatTraces(text);
  const fanqie = fanqieOff ? { problems: [], notes: [], ok: true } : scanFanqieRedlines(text);
  const tone = scanToneGate(text, toneGate);
  // problems = 必须改的；notes = 看一眼就行的（单处套话属于此类，见 scanSlop 顶部判据一）
  const problems = [], notes = [];
  if (minChars > 0) {
    const charLen = String(text || '').replace(/\s/g, '').length;
    if (charLen < minChars) {
      problems.push(`正文字数不足（${charLen} 字，下限 ${minChars} 字）——请扩充实质剧情与细节，严禁缩水`);
    }
  }
  if (forbidFinale) {
    const tail = String(text || '').slice(-300);
    if (/全书完|全本完|大结局完|完本感言/.test(tail)) {
      problems.push(`本书当前处于连载状态，严禁擅自写「全书完 / 大结局 / 完本感言」收尾`);
    }
  }
  for (const p of aiFormat.problems) problems.push(p);
  if (ban.count) problems.push(`禁用词 ${ban.count} 处`);
  if (slop.severity === 'bad') problems.push(`套话 ${slop.count} 处`);
  else if (slop.count) notes.push(`套话 ${slop.count} 处`);
  if (!hook.ok) problems.push(`上一章抛出的「${hook.dropped.join('、')}」这一章没接`);
  if (expo.count) problems.push(`疑似普法旁白 ${expo.count} 段`);
  for (const p of stereo.problems) problems.push(p);
  for (const p of rhythm.problems) problems.push(p);
  for (const p of register.problems) problems.push(p);
  for (const p of fanqie.problems) problems.push(p);
  for (const p of tone.problems) problems.push(p);
  for (const n of (fanqie.notes || [])) notes.push(n);
  return { slop, banned: ban, exposition: expo, hook, stereo, rhythm, register, aiFormat, fanqie, tone, ok: problems.length === 0, problems, notes };
}

// ── 跨章专名一致性：同一个角色有没有被写成两个名字 ──────────────────────
// 靠的是【别名对】配置：把"应该是同一个人/同一个数"的两种写法配成一对，
// 只要两边在全书里都出现过，就是矛盾。比死记硬背一张名单可靠。
export function checkAliases(chapterTexts = [], aliasPairs = []) {
  const all = chapterTexts.join('\n');
  const conflicts = [];
  for (const [a, b, why] of aliasPairs) {
    const inA = all.includes(a), inB = all.includes(b);
    if (inA && inB) {
      const where = (w) => chapterTexts.map((t, i) => (t.includes(w) ? i + 1 : 0)).filter(Boolean);
      conflicts.push({ a, b, why: why || '', aAt: where(a), bAt: where(b) });
    }
  }
  return { conflicts, ok: conflicts.length === 0 };
}

// ── 读一本书卷目录下的所有章节 ──────────────────────────────────────
export function loadVolumeChapters(bookDir, vol) {
  const dir = path.join(bookDir, 'chapters', vol);
  let files = [];
  try { files = fs.readdirSync(dir).filter(f => /^\d+.*\.txt$/i.test(f)).sort(); } catch { return []; }
  return files.map(f => ({
    file: f,
    num: parseInt(f, 10),
    text: (() => { try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch { return ''; } })(),
  }));
}

// ── 读全书所有卷目录下的章节（按全局章号排序）────────────────────────
export function loadAllChapters(bookDir) {
  const root = path.join(bookDir, 'chapters');
  const out = [];
  const walk = (d) => {
    let ents = [];
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { walk(p); continue; }
      if (!/^\d+.*\.txt$/i.test(e.name)) continue;
      let text = '';
      try { text = fs.readFileSync(p, 'utf8'); } catch { text = ''; }
      out.push({
        file: e.name,
        relFile: path.relative(bookDir, p).replace(/\\/g, '/'),
        num: parseInt(e.name, 10),
        text,
      });
    }
  };
  walk(root);
  return out.sort((a, b) => a.num - b.num || a.relFile.localeCompare(b.relFile));
}

// ── 批次审校闸（写完一批后自动跑 gateChapter + checkAliases）──────────
// 仅在书目录存在 gate.json（或显式传 force:true）时启用，以免误伤未配 gate.json 的旧书/测试夹具。
export function chapGateBatch(bookDir, from = 1, to = 0, onLog = () => {}, { force = false } = {}) {
  const gatePath = path.join(bookDir || '', 'gate.json');
  const hasGateFile = Boolean(bookDir && fs.existsSync(gatePath));
  if (!hasGateFile && !force) {
    return { skipped: true, ok: true, failed: [], conflicts: [], instruction: null };
  }
  let conf = {};
  if (hasGateFile) {
    try { conf = JSON.parse(fs.readFileSync(gatePath, 'utf8')); } catch { conf = {}; }
  }
  let ledgerText = '';
  try { ledgerText = fs.readFileSync(path.join(bookDir, 'continuity_ledger.md'), 'utf8'); } catch { ledgerText = ''; }
  const names = namesFromLedger(ledgerText);

  // 审校前先对目标区间执行确定性 AI 格式痕迹净化（自动剥除 * 号、章尾套壳、机械分割线等）
  try {
    cleanBookAiTraces(bookDir, { from: from > 0 ? from : 1, to: to > 0 ? to : 0, onLog });
  } catch {}

  const all = loadAllChapters(bookDir);
  const hi = to > 0 ? to : (all.length ? all[all.length - 1].num : 0);
  const lo = from > 0 ? from : 1;
  const targets = all.filter(c => c.num >= lo && c.num <= hi);
  if (!targets.length) {
    return { skipped: false, ok: true, failed: [], conflicts: [], instruction: null };
  }

  const results = [];
  const failed = [];
  for (const ch of targets) {
    const idx = all.findIndex(x => x.num === ch.num && x.relFile === ch.relFile);
    const prevCh = idx > 0 ? all[idx - 1] : null;
    const history = idx > 1 ? all.slice(0, idx - 1).map(x => x.text).join('\n') : '';
    const th = conf.oralThresholds || {};
    const isAfterwordFile = /完本感言|作者的话|尾声|后记/.test(ch.file);
    const batchMinChars = isAfterwordFile ? 0 : (conf.minChars || 0);
    const res = gateChapter({
      text: ch.text,
      prevText: prevCh ? prevCh.text : '',
      history,
      names,
      banned: conf.banned || [],
      slopOff: conf.slopOff || {},
      expoOff: Boolean(conf.expoOff),
      hookOff: Boolean(conf.hookOff),
      stereoOff: Boolean(conf.stereoOff),
      rhythmOff: Boolean(conf.rhythmOff),
      registerOff: Boolean(conf.registerOff),
      fanqieOff: Boolean(conf.fanqieOff),
      toneGate: conf.toneGate || null,
      oralSet: conf.oralSet,
      oralMarkers: conf.oralMarkers,
      minPerK: th.minPerK ?? conf.minPerK,
      hardFloor: th.hardFloor ?? conf.hardFloor,
      maxShare: th.maxShare ?? conf.maxShare,
      minChars: batchMinChars,
      forbidFinale: conf.forbidFinale !== false && !isAfterwordFile,
    });
    const detailLines = [...res.problems];
    if (res.banned.count) {
      const hits = res.banned.hits.slice(0, 5).map(h => `L${h.line}「${h.word}」${h.why ? `(${h.why})` : ''}`).join('、');
      detailLines.push(`  · 禁用词命中：${hits}`);
    }
    if (res.slop.severity === 'bad') {
      const hits = res.slop.hits.slice(0, 5).map(h => `L${h.line}[${h.kind}]「${h.word}」`).join('、');
      detailLines.push(`  · 套话命中：${hits}`);
    }
    if (res.exposition.count) {
      const hits = res.exposition.hits.slice(0, 3).map(h => `L${h.line}「${h.text}…」`).join('、');
      detailLines.push(`  · 旁白干讲：${hits}`);
    }
    const item = { num: ch.num, file: ch.file, relFile: ch.relFile, ok: res.ok, problems: res.problems, details: detailLines, notes: res.notes, res };
    results.push(item);
    if (!res.ok) failed.push(item);
  }

  // 跨章专名/物种/数目/年龄一致性（aliasPairs）
  const upToHi = all.filter(c => c.num <= hi);
  const aliasRes = Array.isArray(conf.aliasPairs) && conf.aliasPairs.length
    ? checkAliases(upToHi.map(c => c.text), conf.aliasPairs)
    : { conflicts: [], ok: true };
  // 只拦在本批（或含本批）触发的别名冲突，或者全书任何已触发的冲突
  const conflicts = aliasRes.conflicts;

  const ok = failed.length === 0 && conflicts.length === 0;
  const pad = (n) => String(n).padStart(3, '0');
  const reportRel = `reviews/文风与逻辑闸-${pad(lo)}-${pad(hi)}.md`;
  try {
    const revDir = path.join(bookDir, 'reviews');
    fs.mkdirSync(revDir, { recursive: true });
    const lines = [
      `# 文风与逻辑闸报告（第 ${pad(lo)}–${pad(hi)} 章）`,
      '',
      `- 结论：**${ok ? '✅ 全部通过' : `❌ 未通过（${failed.length} 章异常${conflicts.length ? `，${conflicts.length} 处跨章别名冲突` : ''}）`}**`,
      '',
      '## 逐章指标与判定',
      '',
      '| 章 | 文件 | 口语/千字 | 均句长 | 段CV | 句CV | 长句% | 二字碎句 | 套话 | 禁用词 | 结论 |',
      '|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---|',
      ...results.map(r => {
        const reg = r.res.register || {};
        const rhy = r.res.rhythm || {};
        return `| ${pad(r.num)} | \`${r.file}\` | ${reg.perK ?? '-'} | ${reg.meanSent ?? '-'} | ${rhy.paraCV ?? '-'} | ${rhy.sentCV ?? '-'} | ${rhy.longSentRatio != null ? Math.round(rhy.longSentRatio * 100) + '%' : '-'} | ${rhy.staccatoCount ?? 0}${rhy.consecStaccato ? `(连${rhy.consecStaccato})` : ''} | ${r.res.slop.count} | ${r.res.banned.count} | ${r.ok ? '✅' : '❌ ' + r.problems.join('；')} |`;
      }),
      '',
    ];
    if (conflicts.length) {
      lines.push('## 跨章专名/设定冲突（checkAliases）', '');
      for (const c of conflicts) {
        lines.push(`- ❌ **「${c.a}」vs「${c.b}」**${c.why ? `（${c.why}）` : ''}：「${c.a}」见于第 ${c.aAt.join('、')} 章，「${c.b}」见于第 ${c.bAt.join('、')} 章`);
      }
      lines.push('');
    }
    fs.writeFileSync(path.join(bookDir, reportRel), lines.join('\n'), 'utf8');
  } catch {}

  onLog({
    level: ok ? 'info' : 'warn',
    msg: ok
      ? `文风与逻辑闸（${pad(lo)}–${pad(hi)}）：全部通过`
      : `⚠️ 文风与逻辑闸（${pad(lo)}–${pad(hi)}）：${failed.length} 章未过${conflicts.length ? `、${conflicts.length} 处跨章冲突` : ''}（见 ${reportRel}）`,
  });

  if (ok) return { skipped: false, ok: true, failed: [], conflicts: [], reportRel, instruction: null };

  const instrLines = [
    `【文风与逻辑闸未通过——请先就地修好第 ${pad(lo)}–${pad(hi)} 章再继续写新章】`,
    `（完整报告已写入 \`${reportRel}\`，请只改报告指出的句子/段落，不要整章重写）`,
    '',
  ];
  for (const f of failed) {
    instrLines.push(`- **第 ${pad(f.num)} 章（\`${f.relFile}\`）**：`);
    for (const d of f.details) instrLines.push(`  · ${d}`);
  }
  if (conflicts.length) {
    instrLines.push('- **跨章专名/数目/物种冲突（必须全书统一）**：');
    for (const c of conflicts) {
      instrLines.push(`  · 「${c.a}」（第 ${c.aAt.join('、')} 章）与「${c.b}」（第 ${c.bAt.join('、')} 章）同时出现${c.why ? ` —— ${c.why}` : ''}，请统一为正确写法。`);
    }
  }
  instrLines.push('', '修好后请重跑自检确认全部归零，再继续后续章节。');
  return { skipped: false, ok: false, failed, conflicts, reportRel, instruction: instrLines.join('\n') };
}
