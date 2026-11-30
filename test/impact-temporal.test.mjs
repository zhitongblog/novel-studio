import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractChapterChanges, scanDownstreamImpact, buildDownstreamFixPrompt } from '../src/impact.mjs';
import { searchBookHistory, retrieveTemporalContext } from '../src/temporal_rag.mjs';
import {
  commitStateChange,
  getCanonicalStateAsOf,
  addPayoffItem,
  snoozePayoffItem,
  assembleQualityV2Context,
  createSnapshot,
} from '../src/quality_v2.mjs';

function makeTmpBook() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-impact-'));
  fs.mkdirSync(path.join(dir, 'chapters', '卷01'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'outlines'), { recursive: true });
  return dir;
}

test('extractChapterChanges & scanDownstreamImpact catches removed props, title changes, tail drift, outlines & payoffs', () => {
  const dir = makeTmpBook();
  try {
    const oldCh2 = [
      '夜里起风，林砚赶到村口老井边，从青石缝里摸出一枚铜钥匙。',
      '掌柜的叮嘱过，这枚铜钥匙连着地下密室的铁锁，千万不能丢。',
      '林砚把铜钥匙揣进棉袄，又回老井边踩了一遍脚印，才转身回客栈。',
    ].join('\n');
    const newCh2 = [
      '夜里起风，林砚在客栈后堂撞见掌柜，顺手从掌柜袖袋里摸出一枚银令牌。',
      '掌柜脸色大变，忙把后堂门闩插死。',
      '林砚握紧银令牌翻窗离开，径直奔向码头货栈。',
    ].join('\n');

    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '001_风起青石巷.txt'), '第1章 风起青石巷\n林砚初到青石镇，住进老客栈。', 'utf8');
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '002_老井铜钥匙.txt'), oldCh2, 'utf8');
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '003_密室开锁.txt'), '林砚从老井边回来，掏出铜钥匙捅进密室铁锁，咔哒一声推开石门。', 'utf8');
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '005_再查旧账.txt'), '严伯低声提醒：那枚铜钥匙还在你棉袄里吗？', 'utf8');
    fs.writeFileSync(path.join(dir, 'outlines', '卷01分章大纲.md'), '- 第3章：林砚用老井边拿到的铜钥匙打开密室。\n- 第6章：掌柜追查铜钥匙下落。', 'utf8');
    fs.writeFileSync(path.join(dir, 'continuity_ledger.md'), '- 物件：**铜钥匙**（第2章老井边所得）\n', 'utf8');

    // 先对旧版第 2 章打快照，再写入新版第 2 章
    createSnapshot(dir, { scope: 'chapter', scopeId: 'chapters/卷01/002_老井铜钥匙.txt', trigger: 'manual' });
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '002_老井铜钥匙.txt'), newCh2, 'utf8');

    addPayoffItem(dir, {
      title: '老井铜钥匙之谜',
      description: '第2章在老井边摸出的铜钥匙对应密室铁锁',
      setupChapter: 2,
      expectedWindow: [5, 7],
      importance: 4,
    });

    const diff = extractChapterChanges(oldCh2, newCh2, { oldTitle: '老井铜钥匙', newTitle: '后堂银令牌', knownNames: ['林砚', '铜钥匙', '严伯'] });
    assert.equal(diff.titleChanged, true);
    assert.equal(diff.tailChanged, true);
    assert.ok(diff.removedEntities.some(e => e.term === '铜钥匙'), '应识别出已移除的「铜钥匙」');

    const report = scanDownstreamImpact({ dir, title: '测试悬疑书' }, {
      chapterNum: 2,
      newTitle: '后堂银令牌',
      window: 10,
      saveReport: true,
    });
    assert.equal(report.ok, true);
    assert.ok(report.baselineSource.startsWith('snapshot:'), '应自动命中章节快照基线');
    assert.ok(report.bridgeAlert, '章尾变化大应触发第3章衔接预警');
    assert.ok(report.summary.affectedChapters.includes(3), '应检出第3章残留引用');
    assert.ok(report.summary.affectedChapters.includes(5), '应检出第5章残留引用');
    assert.ok(report.outlineHits.length >= 1, '应检出大纲残留引用');
    assert.ok(report.ledgerHits.length >= 1, '应检出台账残留引用');
    assert.ok(report.payoffHits.length >= 1, '应检出受影响伏笔');
    assert.ok(fs.existsSync(report.savedFiles.markdown), '应落盘下游冲突扫描 markdown 报告');

    const prompt = buildDownstreamFixPrompt({ title: '测试悬疑书' }, report);
    assert.ok(prompt.includes('最小局部 Patch 建议') && prompt.includes('铜钥匙'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('temporal_rag strictly enforces beforeChapter cutoff and ranks relevant early chapters', () => {
  const dir = makeTmpBook();
  try {
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '001_青铜虎符初现.txt'), '第1章 青铜虎符初现\n太行山老庙石碑下，主角秦岳掘出半枚铭刻「靖北」二字的青铜虎符，老道士嘱咐切莫让幽州节度使知晓。', 'utf8');
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '002_集市买马.txt'), '第2章 集市买马\n秦岳去城南骡马市挑了一匹黑马，与伙计讨价还价半晌。', 'utf8');
    fs.writeFileSync(path.join(dir, 'chapters', '卷01', '008_虎符终极秘密.txt'), '第8章 虎符终极秘密\n直到此时众人才明白，青铜虎符竟能号令幽州十万铁骑，且老道士早已假死隐居京城。', 'utf8');

    // 查「青铜虎符」并严格截断在 < 第 5 章：必须命中第 1 章，绝不能泄露出第 8 章！
    const res = searchBookHistory(dir, '青铜虎符 幽州', { beforeChapter: 5, topK: 5 });
    assert.equal(res.ok, true);
    assert.ok(res.hits.length >= 1);
    assert.equal(res.hits[0].num, 1, '最相关应为第1章');
    assert.ok(res.hits.every(h => h.num < 5), '严禁召回 >= 5 章的未来剧透内容');

    // 放开截断至 < 第 10 章，第 8 章才允许被召回
    const res2 = searchBookHistory(dir, '青铜虎符 幽州 铁骑', { beforeChapter: 10, topK: 5 });
    assert.ok(res2.hits.some(h => h.num === 8), '放开截断后应可召回第8章');

    // retrieveTemporalContext 注入格式校验
    const ctx = retrieveTemporalContext(dir, { beforeChapter: 9, queryText: '【青铜虎符】在幽州现世', topK: 3 });
    assert.ok(ctx.promptBlock.includes('历史前文时序召回'));
    assert.ok(ctx.hits.every(h => h.num < 7), 'excludeRecent=2 时应跳过紧邻章节专注早期记忆');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('quality_v2 getCanonicalStateAsOf prevents future state leaks & snoozePayoffItem shifts window', () => {
  const dir = makeTmpBook();
  try {
    commitStateChange(dir, {
      layer: 'character_runtime',
      scopeKey: '严伯',
      patch: { status: '在世', location: '青石客栈' },
      sourceChapter: 1,
      autoApproveHighRisk: true,
    });
    commitStateChange(dir, {
      layer: 'character_runtime',
      scopeKey: '严伯',
      patch: { status: '已身亡', location: '城外乱葬岗' },
      sourceChapter: 12,
      autoApproveHighRisk: true,
    });

    const atCh5 = getCanonicalStateAsOf(dir, 5);
    assert.equal(atCh5.character_runtime['严伯'].status, '在世', '回看第5章时严伯必须仍是在世状态');
    const atCh15 = getCanonicalStateAsOf(dir, 15);
    assert.equal(atCh15.character_runtime['严伯'].status, '已身亡', '第15章时严伯应为已身亡');

    const pf = addPayoffItem(dir, {
      title: '密室机关图',
      description: '掌柜留下的残图',
      setupChapter: 3,
      expectedWindow: [10, 12],
      importance: 5,
    });

    // 当前写第 10-12 章批次：应高亮「本批到期必收」
    const ctxDue = assembleQualityV2Context(dir, { currentChapter: 9, batchEndChapter: 11 });
    assert.equal(ctxDue.dueNowCount, 1);
    assert.ok(ctxDue.promptBlock.includes('本批到期必收'));

    // 延后 3 章 → 窗口变为 [13, 15]
    const snoozed = snoozePayoffItem(dir, pf.id, 3, 11);
    assert.deepEqual(snoozed.expectedWindow, [13, 15]);
    assert.equal(snoozed.snoozeCount, 1);
    const ctxAfter = assembleQualityV2Context(dir, { currentChapter: 9, batchEndChapter: 11 });
    assert.equal(ctxAfter.dueNowCount, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
