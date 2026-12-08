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
  auditOnlineChapters,
  partitionReplaceChapters,
  publishBook,
  FanqiePublisher,
} from '../src/fanqie.mjs';
import {
  validateSequentialChapters as reExportedValidator,
  auditOnlineChapters as reExportedAudit,
  partitionReplaceChapters as reExportedPartition,
  bookVolNum,
} from '../src/publish.mjs';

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

test('auditOnlineChapters：精准识别线上遗漏章节、重复章号与倒序错位', () => {
  assert.strictEqual(reExportedAudit, auditOnlineChapters);
  assert.strictEqual(reExportedPartition, partitionReplaceChapters);

  const clean = auditOnlineChapters([
    { volIdx: 1, idx: 1, title: '第1章 起', itemId: 'i1' },
    { volIdx: 1, idx: 2, title: '第2章 承', itemId: 'i2' },
    { volIdx: 2, idx: 10001, title: '第3章 转', itemId: 'i3' },
  ]);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.missing, []);
  assert.deepEqual(clean.outOfOrder, []);

  // 模拟《胖橘猫》场景：缺第 4 章 + 第 6 章排在第 5 章前 + 第 2 章重复
  const broken = auditOnlineChapters([
    { volIdx: 1, idx: 1, title: '第1章 a', itemId: 'a1' },
    { volIdx: 1, idx: 2, title: '第2章 b', itemId: 'a2' },
    { volIdx: 1, idx: 3, title: '第2章 b2', itemId: 'a2b' },
    { volIdx: 1, idx: 4, title: '第3章 c', itemId: 'a3' },
    { volIdx: 1, idx: 5, title: '第6章 f', itemId: 'a6' },
    { volIdx: 1, idx: 6, title: '第5章 e', itemId: 'a5' },
  ]);
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.missing, [4]);
  assert.equal(broken.duplicates.length, 1);
  assert.equal(broken.duplicates[0].num, 2);
  assert.equal(broken.outOfOrder.length, 1);
  assert.equal(broken.outOfOrder[0].prevNum, 6);
  assert.equal(broken.outOfOrder[0].num, 5);
});

test('validateSequentialChapters：线上存在遗漏/乱序或目标替换区间缺首缺尾时一律硬拦截', () => {
  const onlineGapAudit = auditOnlineChapters([
    { volIdx: 1, idx: 1, title: '第1章 a', itemId: 'i1' },
    { volIdx: 1, idx: 2, title: '第3章 c', itemId: 'i3' },
  ]);
  const rBlocked = validateSequentialChapters([mkCh(4)], { onlineMax: 3, onlineAudit: onlineGapAudit });
  assert.equal(rBlocked.ok, false);
  assert.equal(rBlocked.code, 'online_gap');
  assert.match(rBlocked.reason, /第 2 章/);

  // 替换区间 [88..91] 若缺首章 88 或缺末章 91 必须拦下
  const rStartMiss = validateSequentialChapters([mkCh(89), mkCh(90), mkCh(91)], { expectedFrom: 88, expectedTo: 91 });
  assert.equal(rStartMiss.ok, false);
  assert.equal(rStartMiss.code, 'range_start_missing');

  const rEndMiss = validateSequentialChapters([mkCh(88), mkCh(89), mkCh(90)], { expectedFrom: 88, expectedTo: 91 });
  assert.equal(rEndMiss.ok, false);
  assert.equal(rEndMiss.code, 'range_end_missing');
});

test('partitionReplaceChapters：替换区间遇线上丢失章节拆出补发并附带调序提醒', () => {
  const chs = [mkCh(87), mkCh(88), mkCh(89), mkCh(90)];
  const onlineMap = {
    87: { itemId: 'id87' },
    90: { itemId: 'id90' },
  };
  const part = partitionReplaceChapters(chs, onlineMap, { onlineMax: 600 });
  assert.deepEqual(part.toEdit.map(c => c.num), [87, 90]);
  assert.equal(part.toEdit[0].itemId, 'id87');
  assert.equal(part.toEdit[1].itemId, 'id90');
  assert.deepEqual(part.toFill.map(c => c.num), [88, 89]);
  assert.equal(part.toFill[0].mode, 'new');
  assert.equal(part.toFill[0].isMissingFill, true);
  assert.equal(part.needsReorderWarning, true);
  assert.deepEqual(part.reorderNums, [88, 89]);
});

test('FanqiePublisher.editLoop：替换遇线上丢失章直接补发而非跳过；补发失败则原地暂停', async () => {
  const fakeClient = { sleep: async () => {}, evaluate: async () => 1 };
  const pub = new FanqiePublisher(fakeClient);
  pub.onLog = () => {};
  const edited = [];
  const filled = [];

  pub.editChapter = async (ch, num) => {
    if (num === 88) return { success: false, notFound: true, message: '未找到第 88 章' };
    edited.push(num);
    return { success: true };
  };
  pub.fillMissingChapter = async (ch, num) => {
    filled.push(num);
    return { success: true };
  };

  pub.setChapters([mkCh(87, { mode: 'edit' }), mkCh(88, { mode: 'edit' }), mkCh(89, { mode: 'edit' })]);
  await pub.start({ bookId: 'B1', editMode: true, onlineMax: 600, intervalSeconds: 0 });

  assert.equal(pub.status, 'completed');
  assert.deepEqual(edited, [87, 89]);
  assert.deepEqual(filled, [88], '第 88 章线上丢失时必须直接调用 fillMissingChapter 补发');
  assert.deepEqual(pub.filledMissing, [88]);
  assert.deepEqual(pub.skipped || [], [], '默认替换模式绝不允许跳过丢失章节');

  // 补发失败时必须原地硬停，绝不能跳过
  const pub2 = new FanqiePublisher(fakeClient);
  pub2.onLog = () => {};
  const edited2 = [];
  pub2.editChapter = async (ch, num) => {
    if (num === 88) return { success: false, notFound: true, message: '未找到第 88 章' };
    edited2.push(num);
    return { success: true };
  };
  pub2.fillMissingChapter = async () => ({ success: false, message: '模拟补发失败' });
  pub2.setChapters([mkCh(87, { mode: 'edit' }), mkCh(88, { mode: 'edit' }), mkCh(89, { mode: 'edit' })]);
  await pub2.start({ bookId: 'B1', editMode: true, onlineMax: 600, intervalSeconds: 0 });

  assert.equal(pub2.status, 'paused');
  assert.equal(pub2.interruptReason, 'fill_missing_failed');
  assert.deepEqual(edited2, [87], '第 88 章补发失败后必须停住，不许跳过继续发 89');
});
