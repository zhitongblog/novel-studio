import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { auditBookLogic, preFinishAudit, findUnsyncedRewrites } from '../src/logicaudit.mjs';

function mkBook(files = {}, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-logicaudit-'));
  const chDir = path.join(dir, 'chapters', '卷01');
  fs.mkdirSync(chDir, { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(chDir, name), content, 'utf8');
  }
  if (extra.bible) fs.writeFileSync(path.join(dir, 'novel_bible.md'), extra.bible, 'utf8');
  if (extra.index) fs.writeFileSync(path.join(dir, 'chapter_index.md'), extra.index, 'utf8');
  if (extra.hashes) fs.writeFileSync(path.join(dir, '.published-hashes.json'), JSON.stringify(extra.hashes), 'utf8');
  return { dir, title: '测试书', publish: extra.publish || {} };
}

const padBody = (base) => base + '\n\n' + '江南春风吹过青石巷，茶棚里几个赶集的货郎喝着热茶说笑，街口石桥边新抽了柳芽。'.repeat(40);

describe('logicaudit — 全书逻辑体检与完结前防呆闸', () => {
  it('flags missing chapter, duplicate paragraph, resurrection, and AI symbols', () => {
    const dup = '这一段完全一模一样的重复段落超过三十五个汉字用来触发重复段落静态扫描规则校验通过。';
    const book = mkBook({
      '001_开局.txt': padBody('李斯当场毙命于寝殿之中。'),
      '003_大结局.txt': padBody(`李斯冷笑道：“朕今日亲自督战。”\n\n${dup}\n\n${dup}\n\n**加粗残留**\n\n（本章完）`),
    }, {
      bible: '# 测试\n**李斯**：丞相\n',
      index: '| 1 | 开局 |\n',
    });

    const r = auditBookLogic(book, { chars: ['李斯'] });
    assert.equal(r.ok, false);
    assert.deepEqual(r.missingNums, [2]);
    assert.equal(r.duplicateParagraphs.length, 1);
    assert.equal(r.resurrections.length, 1);
    assert.equal(r.resurrections[0].name, '李斯');
    assert.equal(r.resurrections[0].diedAt, 1);
    assert.deepEqual(r.resurrections[0].laterChapters, [3]);
    assert.equal(r.aiSymbols.flaggedChapters.length, 1);
    fs.rmSync(book.dir, { recursive: true, force: true });
  });

  it('ignores hypothetical / fake-death mentions so patched logic passes cleanly', () => {
    const ch1 = padBody('胡亥低喝亲信对外只准传李斯已经气绝，暗中将他抬去灌药救活。');
    const ch2 = padBody('李斯拱手道：“老臣奉旨镇守咸阳。”\n\n全书完。');
    const sha = (s) => crypto.createHash('sha1').update(s.trim(), 'utf8').digest('hex');
    const book = mkBook({
      '001_假死局.txt': ch1,
      '002_大结局.txt': ch2,
    }, {
      bible: '# 测试\n\n> 状态：【已完结】\n**李斯**：丞相\n',
      index: '| 1 | 假死局 |\n| 2 | 大结局 |\n\n全书完\n',
      hashes: { '1': sha(ch1), '2': sha(ch2) },
      publish: { publishedMax: 2 },
    });

    const pf = preFinishAudit(book, { chars: ['李斯'] });
    assert.equal(pf.autoFinishForbidden, true);
    assert.equal(pf.readyToFinish, true);
    assert.deepEqual(pf.blockers, []);
    assert.equal(pf.unsyncedCount, 0);
    fs.rmSync(book.dir, { recursive: true, force: true });
  });

  it('blocks completion when local polished chapters are not yet synced to platform', () => {
    const ch1Old = padBody('旧版本第一章内容。');
    const ch1New = padBody('升级后的黄金钩子第一章内容。');
    const ch2 = padBody('圆满收官大结局。\n\n全书完。');
    const sha = (s) => crypto.createHash('sha1').update(s.trim(), 'utf8').digest('hex');
    const book = mkBook({
      '001_开局.txt': ch1New,
      '002_大结局.txt': ch2,
    }, {
      bible: '# 测试\n\n> 状态：【已完结】\n',
      index: '| 1 | 开局 |\n| 2 | 大结局 |\n\n全书完\n',
      hashes: { '1': sha(ch1Old), '2': sha(ch2) },
      publish: { publishedMax: 2 },
    });

    const u = findUnsyncedRewrites(book);
    assert.deepEqual(u.chapters, [1]);
    const pf = preFinishAudit(book);
    assert.equal(pf.readyToFinish, false);
    assert.equal(pf.unsyncedCount, 1);
    assert.ok(pf.blockers.some(b => b.includes('尚未同步至平台')));
    fs.rmSync(book.dir, { recursive: true, force: true });
  });
});
