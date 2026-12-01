// 起点发布器纯逻辑与安全护栏测试（不触碰真实线上数据）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  chapterNumOf,
  formatQidianTitle,
  parseQidianSlots,
  planQidianSchedule,
  stopQidianPublish,
  isQidianStopping,
  clearQidianStop,
} from '../src/qidian.mjs';

test('chapterNumOf 正确解析阿拉伯数字与中文数字（含零/百/两）', () => {
  assert.equal(chapterNumOf('第一章 月息三分灵石贷'), 1);
  assert.equal(chapterNumOf('第26章 陈胜死讯'), 26);
  assert.equal(chapterNumOf('第一百零八章 梁山聚义'), 108);
  assert.equal(chapterNumOf('第两百一十五章 终战'), 215);
  assert.equal(chapterNumOf('楔子'), 0);
});

test('formatQidianTitle 规范化为起点惯用中文序章标题', () => {
  assert.equal(formatQidianTitle(4, '第4章 拿捏污废律反将一军'), '第四章 拿捏污废律反将一军');
  assert.equal(formatQidianTitle(12, '松木干馏产炭醋'), '第十二章 松木干馏产炭醋');
  assert.equal(formatQidianTitle(3, '第三章：丹堂执事三观碎裂'), '第三章 丹堂执事三观碎裂');
});

test('parseQidianSlots 解析时段并确保每日多章自动错峰', () => {
  assert.deepEqual(parseQidianSlots('', 2), ['12:00', '18:00']);
  assert.deepEqual(parseQidianSlots('20:30, 08:00', 2), ['08:00', '20:30']);
  assert.deepEqual(parseQidianSlots('12:00，18:00，21:00', 3), ['12:00', '18:00', '21:00']);
  // 只填一个时间但每日 2 章 → 自动补一个间隔 >= 150 分钟的错峰时段
  const s = parseQidianSlots('18:00', 2);
  assert.equal(s.length, 2);
  assert.ok(s.includes('18:00'));
  const mins = s.map(t => { const [h, m] = t.split(':').map(Number); return h * 60 + m; });
  assert.ok(Math.abs(mins[1] - mins[0]) >= 150, `两个时段间隔应 >= 150 分钟，实际 ${s.join(' / ')}`);
});

test('planQidianSchedule 严格递增、接续线上已定时时间、绝不排到过去', () => {
  const chs = [
    { num: 3, title: '第三章 丹堂执事三观碎裂' },
    { num: 4, title: '第4章 拿捏污废律反将一军' },
    { num: 5, title: '第5章 烧杯显黑当众拆台' },
  ];
  const now = new Date(2026, 11, 1, 12, 45, 0); // 2026-12-01 12:45
  const plan = planQidianSchedule(chs, {
    timeStr: '12:00, 18:00',
    chaptersPerDay: 2,
    latestScheduleAt: '2026-12-01 18:00:00',
    now,
  });
  assert.equal(plan.length, 3);
  // 12-01 18:00 已被第 2 章占用，第 3 章必须顺延到 12-02 12:00
  assert.equal(plan[0].at, '2026-12-02 12:00');
  assert.equal(plan[1].at, '2026-12-02 18:00');
  assert.equal(plan[2].at, '2026-12-03 12:00');
  assert.equal(plan[1].title, '第四章 拿捏污废律反将一军');
});

test('stopQidianPublish 停止信号可设置、查询与清理', () => {
  const cbid = '37600852907695308';
  clearQidianStop(cbid);
  assert.equal(isQidianStopping(cbid), false);
  stopQidianPublish(cbid);
  assert.equal(isQidianStopping(cbid), true);
  clearQidianStop(cbid);
  assert.equal(isQidianStopping(cbid), false);
});

test('安全护栏：起点定时提交使用 .btn-send-timing，识别新书5000字上限与安全验证，且服务端已路由起点接口', () => {
  const qdSrc = fs.readFileSync(new URL('../src/qidian.mjs', import.meta.url), 'utf8');
  assert.ok(qdSrc.includes('.btn-send-timing'), '定时发布必须点 .btn-send-timing');
  assert.ok(qdSrc.includes('五千字'), '必须识别新书 5000 字/5 章审核上限并体面停手');
  assert.ok(qdSrc.includes('getVolumeChapters') && qdSrc.includes('getDraftChapters'), '必须走起点官方只读接口核验状态');
  assert.ok(qdSrc.includes('ensureSafePage'), '必须包含登录与安全验证/滑块检测');

  const srvSrc = fs.readFileSync(new URL('../src/server.mjs', import.meta.url), 'utf8');
  assert.ok(srvSrc.includes("'/api/qidian/books'"), 'server.mjs 应提供 /api/qidian/books');
  assert.ok(srvSrc.includes('previewQidian') && srvSrc.includes('publishToQidian'), 'server.mjs 应接入起点预览与发布');

  const pubSrc = fs.readFileSync(new URL('../src/publish.mjs', import.meta.url), 'utf8');
  assert.ok(pubSrc.includes("effectiveMode === 'publish' && newCh.length > 1"), '立即发布必须受单次 1 章反风控保护');
});
