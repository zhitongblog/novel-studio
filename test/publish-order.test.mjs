// 严格顺序发布加固自测（番茄 + 起点共用顺序校验器 + FanqiePublisher 运行时护栏）。
//
// 覆盖 4 类曾造成线上乱序的根因：
//   1. 断号跳章 / 补发旧章（num <= onlineMax 或首章 != onlineMax + 1 或批内断号）
//   2. 重复章号 / 乱序输入
//   3. 多卷模式下漏卷名或卷号倒退（防止第1卷的章被默发进第3卷）
//   4. 发布循环中某章失败/锁定/提交状态不明时误判成功或跳过发下一章
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateSequentialChapters,
  publishBook,
  FanqiePublisher,
} from '../src/fanqie.mjs';
import { validateSequentialChapters as reExportedValidator, bookVolNum } from '../src/publish.mjs';

const mkCh = (num, extra = {}) => ({
  num,
  chapterNumber: num,
  title: `第${num}章 测试章节`,
  content: '这是一段用于单测的正文内容。',
  mode: 'new',
  ...extra,
});

test('publish.mjs 与 fanqie.mjs 共用同一个顺序校验函数', () => {
  assert.strictEqual(reExportedValidator, validateSequentialChapters);
});

test('validateSequentialChapters：正常连续序列通过（含新书从第1章起、续更从 onlineMax+1 起）', () => {
  const r1 = validateSequentialChapters([mkCh(1), mkCh(2), mkCh(3)], { onlineMax: 0 });
  assert.equal(r1.ok, true);
  assert.equal(r1.from, 1);
  assert.equal(r1.to, 3);
  assert.equal(r1.count, 3);

  const r2 = validateSequentialChapters([mkCh(251), mkCh(252)], { onlineMax: 250 });
  assert.equal(r2.ok, true);
  assert.equal(r2.from, 251);
  assert.equal(r2.to, 252);
});

test('validateSequentialChapters：拦截乱序、重号、批内断号、起始断号、旧章回填、非法章号', () => {
  // 乱序
  const rOrder = validateSequentialChapters([mkCh(12), mkCh(11), mkCh(13)]);
  assert.equal(rOrder.ok, false);
  assert.equal(rOrder.code, 'out_of_order');

  // 重号
  const rDup = validateSequentialChapters([mkCh(11), mkCh(12), mkCh(12), mkCh(13)]);
  assert.equal(rDup.ok, false);
  assert.equal(rDup.code, 'duplicate');

  // 批内断号（缺第 13 章）
  const rGap = validateSequentialChapters([mkCh(11), mkCh(12), mkCh(14)], { onlineMax: 10 });
  assert.equal(rGap.ok, false);
  assert.equal(rGap.code, 'gap');
  assert.match(rGap.reason, /第 13 章/);

  // 起始断号（线上 258，首章 260 缺 259）
  const rStartGap = validateSequentialChapters([mkCh(260), mkCh(261)], { onlineMax: 258 });
  assert.equal(rStartGap.ok, false);
  assert.equal(rStartGap.code, 'start_gap');
  assert.match(rStartGap.reason, /第 259 章/);

  // 新书不从第 1 章起
  const rNewBookGap = validateSequentialChapters([mkCh(2), mkCh(3)], { onlineMax: 0 });
  assert.equal(rNewBookGap.ok, false);
  assert.equal(rNewBookGap.code, 'start_gap');

  // 禁止新建模式回填旧章（线上 250，试图新发 184）
  const rBackfill = validateSequentialChapters([mkCh(184)], { onlineMax: 250 });
  assert.equal(rBackfill.ok, false);
  assert.equal(rBackfill.code, 'backfill');

  // 非法章号
  const rInvalid = validateSequentialChapters([{ title: '无编号章', content: 'x' }]);
  assert.equal(rInvalid.ok, false);
  assert.equal(rInvalid.code, 'invalid_num');
});

test('validateSequentialChapters：多卷模式下拦截缺卷名与卷号倒退', () => {
  const rMissVol = validateSequentialChapters(
    [mkCh(10, { volumeText: '第一卷：开端' }), mkCh(11, { volumeText: '' })],
    { onlineMax: 9, requireVolumeText: true }
  );
  assert.equal(rMissVol.ok, false);
  assert.equal(rMissVol.code, 'volume_missing');

  const rRegress = validateSequentialChapters(
    [
      mkCh(457, { vol: '卷03_魔道风云' }),
      mkCh(458, { vol: '卷01_初入仙门' }),
    ],
    { onlineMax: 456, checkVolumeOrder: true, volNumFn: (c) => bookVolNum(c.vol) }
  );
  assert.equal(rRegress.ok, false);
  assert.equal(rRegress.code, 'volume_regression');

  const rVolOk = validateSequentialChapters(
    [
      mkCh(457, { vol: '卷03_魔道风云', volumeText: '第三卷：魔道风云' }),
      mkCh(458, { vol: '卷04_九州风云', volumeText: '第四卷：九州风云' }),
    ],
    { onlineMax: 456, requireVolumeText: true, checkVolumeOrder: true, volNumFn: (c) => bookVolNum(c.vol) }
  );
  assert.equal(rVolOk.ok, true);
});

test('publishBook：未碰浏览器前直接拦死断号/乱序/回填旧章批次', async () => {
  const rGap = await publishBook({
    bookId: 'BOOK_TEST',
    chapters: [mkCh(11), mkCh(13)],
    config: { onlineMax: 10 },
    onLog: () => {},
  });
  assert.equal(rGap.ok, false);
  assert.equal(rGap.blocked, true);
  assert.equal(rGap.orderBlocked, true);
  assert.equal(rGap.published, 0);
  assert.equal(rGap.orderError?.code, 'gap');

  const rBackfill = await publishBook({
    bookId: 'BOOK_TEST',
    chapters: [mkCh(184)],
    config: { onlineMax: 250 },
    onLog: () => {},
  });
  assert.equal(rBackfill.ok, false);
  assert.equal(rBackfill.orderError?.code, 'backfill');
});

test('FanqiePublisher.start：拒绝启动含断号/乱序的新建批次', async () => {
  const fakeClient = { sleep: async () => {}, getTabs: async () => [] };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  let called = 0;
  pub.publishChapter = async () => { called++; return { success: true }; };

  pub.setChapters([mkCh(261), mkCh(264)]);
  await pub.start({ bookId: 'B1', onlineMax: 260, intervalSeconds: 0 });

  assert.equal(pub.status, 'paused');
  assert.equal(pub.interruptReason, 'order_violation');
  assert.equal(called, 0, '顺序校验失败时一章都不许调用 publishChapter');
});

test('FanqiePublisher.publishLoop：单章失败后严格原地暂停，绝不跳过发下一章', async () => {
  const fakeClient = { sleep: async () => {}, getTabs: async () => [] };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  const attempted = [];
  pub.clickNewChapter = async () => true;
  pub.waitForNewChapterPage = async () => true;
  pub.publishChapter = async (ch) => {
    attempted.push(ch.chapterNumber);
    if (ch.chapterNumber === 12) {
      return { success: false, message: '模拟第12章失败' };
    }
    return { success: true };
  };

  pub.setChapters([mkCh(11), mkCh(12), mkCh(13)]);
  await pub.start({ bookId: 'B1', onlineMax: 10, intervalSeconds: 0 });

  assert.equal(pub.status, 'paused');
  assert.equal(pub.interruptReason, 'repeated_failure');
  assert.equal(pub.currentIndex, 1, '应停在第12章(index=1)');
  assert.deepEqual(attempted, [11, 12, 12, 12], '第12章失败后只能重试本章并暂停，绝不能跳过发第13章');
});

test('FanqiePublisher.publishLoop：运行时若下章章号不连续（防外部篡改）立刻硬停', async () => {
  const fakeClient = { sleep: async () => {}, getTabs: async () => [] };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  const attempted = [];
  pub.publishChapter = async (ch) => {
    attempted.push(ch.chapterNumber);
    if (ch.chapterNumber === 11) {
      // 模拟运行中途第 2 个元素被意外篡改为跳号
      pub.chapters[1] = mkCh(14);
    }
    return { success: true };
  };

  pub.setChapters([mkCh(11), mkCh(12), mkCh(13)]);
  await pub.start({ bookId: 'B1', onlineMax: 10, intervalSeconds: 0 });

  assert.equal(pub.status, 'paused');
  assert.equal(pub.interruptReason, 'order_violation');
  assert.deepEqual(attempted, [11], '发现下一章不是 12 后必须在调用 publishChapter 前拦截');
});

test('FanqiePublisher.publishChapter：多卷模式缺少 volumeText 必须暂停，不得静默发往最新卷', async () => {
  const fakeClient = { sleep: async () => {} };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  pub.config = {
    bookId: 'B1',
    matchVolumes: true,
    fanqieVolumes: ['第三卷：魔道风云', '第二卷：宗门风云', '第一卷：初入仙门'],
  };

  const r = await pub.publishChapter(mkCh(88, { volumeText: '' }));
  assert.equal(r.success, false);
  assert.equal(r.needsIntervention, true);
  assert.equal(r.reason, 'volume_missing');
});

test('FanqiePublisher.publishChapter：点击确认发布前遇到「当前章节不可修改」绝不能误判成功跳过', async () => {
  const fakeClient = {
    sleep: async () => {},
    pageContains: async () => false,
    evaluate: async () => false,
  };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  pub.config = { bookId: 'B1', fanqieVolumes: [] };
  pub.injectContent = async () => {};
  pub.clickNextStep = async () => {};
  pub.handleDetectionModeDialog = async () => false;
  pub.handleTypoDialog = async () => false;
  pub.handleRiskDetection = async () => ({ triggered: false });
  pub.handleConflict = async () => false;
  pub.checkBlockingErrors = async () => ({
    hasError: true,
    reason: 'chapter_locked',
    message: '当前章节不可修改，请联系责编',
  });

  const r = await pub.publishChapter(mkCh(259));
  assert.equal(r.success, false, '尚未确认发布时遇到锁定错误绝不能返回 success:true 导致跳过本章');
  assert.equal(r.needsIntervention, true);
  assert.equal(r.reason, 'chapter_locked');
});

test('FanqiePublisher.publishChapter：提交后未确认离开编辑页必须暂停人工核对（不盲目重试）', async () => {
  const fakeClient = {
    sleep: async () => {},
    pageContains: async (kws) => kws.includes('发布设置'),
    evaluate: async () => false,
  };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  pub.config = { bookId: 'B1', fanqieVolumes: [] };
  pub.injectContent = async () => {};
  pub.clickNextStep = async () => {};
  pub.handleDetectionModeDialog = async () => false;
  pub.handleTypoDialog = async () => false;
  pub.handleRiskDetection = async () => ({ triggered: false });
  pub.handleConflict = async () => false;
  pub.checkBlockingErrors = async () => ({ hasError: false });
  pub.waitForPublishDialog = async () => true;
  pub.handlePublishDialog = async () => ({ success: true });
  pub.waitForPublishComplete = async () => false;

  const r = await pub.publishChapter(mkCh(259));
  assert.equal(r.success, false);
  assert.equal(r.needsIntervention, true);
  assert.equal(r.reason, 'publish_uncertain');
});
