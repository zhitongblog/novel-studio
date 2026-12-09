import test from 'node:test';
import assert from 'node:assert/strict';
import { scanToneGate, gateChapter } from '../src/chapgate.mjs';

const CFG = {
  maxLong65Sentences: 0,
  maxAvgParaHz: 46,
  minShortParaPct: 28,
  maxAvgSentHz: 29,
  maxBangsPerChapter: 10,
  maxDashesPerChapter: 2,
  maxGuOuCliches: 0,
};

test('scanToneGate is disabled when cfg is null', () => {
  const res = scanToneGate('微微颔首，眸光如雪。', null);
  assert.equal(res.enabled, false);
  assert.equal(res.ok, true);
  assert.equal(res.problems.length, 0);
});

test('scanToneGate catches monster >65-char sentence, gu-ou cliches, bangs and dashes', () => {
  const monster =
    '他站在官道边上望着远处缓缓驶来的那辆挂着青布帘子的骡车心里头一边琢磨着昨夜义庄里头那个老仵作吞吞吐吐没肯说全的那半句话一边又把袖子底下藏着的那半块带着豁口的铜牌重新摸了一遍确认没滑下去。';
  const text = [
    monster,
    '她微微颔首，唇角浮出一丝淡笑，眸光如雪，神色愈发凝重。',
    '这怎么可能！！——他愣住了——又退了一步——再退一步。',
    '好家伙！真邪门！快看！快走！别停！拦住！上啊！动手！拿人！别跑！住手！',
    '短句测试。',
  ].join('\n');
  const res = scanToneGate(text, CFG);
  assert.equal(res.ok, false);
  assert.equal(res.long65Count, 1);
  assert.ok(res.guOuHits.length >= 4);
  assert.ok(res.doubleBangs >= 1);
  assert.ok(res.dashes >= 3);
  assert.ok(res.problems.some(p => p.includes('超长串烧句')));
  assert.ok(res.problems.some(p => p.includes('古偶/播音腔套词')));
  assert.ok(res.problems.some(p => p.includes('感叹号')));
  assert.ok(res.problems.some(p => p.includes('破折号')));
});

test('scanToneGate passes crisp Wu Song live-voice prose and integrates in gateChapter', () => {
  const clean = [
    '风把酒幌吹得啪啪响。',
    '武松提着那把哨棒进门，一屁股坐到条凳上，伸手敲了敲油腻的桌面。',
    '“小二，切两斤熟牛肉，筛三碗浑酒来。别拿昨儿剩的糊弄人。”',
    '伙计瞅了他一眼，手脚麻利地抹布一甩，应得痛快。',
    '窗外头雨丝斜着打下来，街面上没几个行人。',
    '武松低头看了一眼自个儿的虎口，血痂刚结起来，还扯得生疼。',
    '这趟差事，压根没表面上看着那么省事。',
  ].join('\n');
  const res = scanToneGate(clean, CFG);
  assert.equal(res.ok, true, `unexpected problems: ${res.problems.join('; ')}`);
  assert.equal(res.long65Count, 0);
  assert.equal(res.guOuHits.length, 0);

  const gated = gateChapter({
    text: clean,
    toneGate: CFG,
    rhythmOff: true,
    registerOff: true,
    stereoOff: true,
    expoOff: true,
    hookOff: true,
  });
  assert.equal(gated.ok, true);
  assert.equal(gated.tone.enabled, true);
});

test('scanToneGate catches diary/chronicle timestamps when maxDiaryStamps=0', () => {
  const diary = [
    '九月二十八日清晨，秋高气爽，草叶上凝着白霜。',
    '武松提着刀走出院门。',
    '子时正刻。',
    '暗巷里响起三声竹梆子。',
    '次日一早，人群挤满街口。',
  ].join('\n');
  const res = scanToneGate(diary, { ...CFG, maxDiaryStamps: 0 });
  assert.equal(res.ok, false);
  assert.equal(res.diaryHits.length, 3);
  assert.ok(res.problems.some(p => p.includes('编年体日记')));
});
