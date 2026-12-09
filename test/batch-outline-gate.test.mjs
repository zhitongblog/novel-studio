import test from 'node:test';
import assert from 'node:assert/strict';
import { auditOutline } from '../src/outlinegate.mjs';
import { scanBatchDiversity } from '../src/batchgate.mjs';

test('auditOutline blocks diary-timestamp leads, banned words, gaps and duplicate titles', () => {
  const badOutline = [
    '- **241《雨夜鬼市》**：政和七年十月初一，武松坐运河船进京查银票案。',
    '- **243《雨夜鬼市》**：次日清晨，天刚亮就去破密室案。',
  ].join('\n');
  const r = auditOutline(badOutline, {
    banned: [{ word: '运河' }, { word: '银票' }, { word: '密室' }],
    expectCount: 3,
  });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => p.includes('断号')));
  assert.ok(r.problems.some(p => p.includes('日记时间戳')));
  assert.ok(r.problems.some(p => p.includes('重名')));
  assert.ok(r.problems.some(p => p.includes('禁用词')));
});

test('auditOutline passes clean conflict-first outline', () => {
  const goodOutline = [
    '- **241《南衙接印立铁规，州桥暗市闻血灯》**：武松履新开封府巡捕总捕头，一脚踹翻南衙摆谱老油子，夜巡相国寺暗巷撞见薄如蝉翼的人皮灯笼。',
    '- **242《鬼市竞拍逢月白，双龙玉佩压豪奴》**：相国寺深宵鬼市竞价激烈，武松与女扮男装的永嘉郡主赵令仪初次交锋，联手逼退勋贵恶仆。',
  ].join('\n');
  const r = auditOutline(goodOutline, { banned: [{ word: '运河' }, { word: '银票' }], expectCount: 2 });
  assert.equal(r.ok, true, r.problems.join('; '));
});

test('scanBatchDiversity catches consecutive weather openings, ending cliches, and seam re-hash', () => {
  const chaps = [
    { num: 1, title: '甲', text: '秋风卷过青石巷。\n\n武松一脚踹开门，把账簿拍在柜台上。掌柜吓得连退三步，打翻了半碗滚烫粗茶。' },
    { num: 2, title: '乙', text: '细雨打湿了高墙青瓦。\n\n把账簿拍在柜台上。掌柜吓得连退三步，打翻了半碗滚烫粗茶。\n\n他冷笑一声，按住刀柄，望向远方。' },
    { num: 3, title: '丙', text: '寒霜压在城门楼上。\n\n铁柱抡起齐眉棍砸开铁锁。' },
    { num: 4, title: '丁', text: '“少废话！”武松把令牌拍到案上。\n\n众人鸦雀无声。' },
    { num: 5, title: '戊', text: '油灯爆出个火星。\n\n沈清棠用竹签挑起一粒红砂。' },
  ];
  const r = scanBatchDiversity(chaps);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some(p => p.includes('天气/景物开篇偏高')));
  assert.ok(r.problems.some(p => p.includes('连续 3 章')));
  assert.ok(r.problems.some(p => p.includes('章尾摆拍')));
  assert.ok(r.problems.some(p => p.includes('跨章接缝疑似复述')));
});

test('scanBatchDiversity passes varied, crisp, non-overlapping batch', () => {
  const chaps = [
    { num: 1, title: '甲', text: '“开门！”铁柱一巴掌拍得朱漆门板嗡嗡直颤。\n\n门后小吏缩着脖子探出半张脸。' },
    { num: 2, title: '乙', text: '瓷碗啪嗒摔在青砖地上，碎成七八瓣。\n\n沈清棠蹲下身，拿竹签挑起一撮暗红粉末。' },
    { num: 3, title: '丙', text: '汴河漕埠上号子声震天，苏晚卿踩着跳板一步跨上栈桥。\n\n两箱账册齐齐码在眼前。' },
    { num: 4, title: '丁', text: '冷风顺着砖缝往脖领子里钻，陆小猴伏在瓦脊上一动不动。\n\n院角那扇小木门终于吱呀开了条缝。' },
    { num: 5, title: '戊', text: '紫金鱼符拍在紫檀公案上，满堂捕快瞬间噤声。\n\n武松拎起案卷，目光扫过一排低头装聋的老捕头。' },
  ];
  const r = scanBatchDiversity(chaps);
  assert.equal(r.ok, true, r.problems.join('; '));
});
