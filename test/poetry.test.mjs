import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  poetryStats,
  listDynasties,
  searchAuthors,
  searchPoems,
  searchMingju,
  randomPoetry,
  inferBookMaxDynasty,
  recommendForScene,
  buildPoetryPromptSection,
} from '../src/poetry.mjs';

describe('poetry — 本机中国古诗词资源库与写作智能引诗引擎', () => {
  it('loads local offline poetry library with rich corpus stats', () => {
    const st = poetryStats();
    assert.equal(st.available, true, '本机诗词资源库 D:\\PM\\storybook\\poetry-lib 应已落盘可用');
    assert.ok(st.counts.poems >= 20000, `古诗文数量应 >= 20000，实际 ${st.counts.poems}`);
    assert.ok(st.counts.mingju >= 8000, `名句数量应 >= 8000，实际 ${st.counts.mingju}`);
    assert.ok(st.counts.authors >= 4000, `诗人数量应 >= 4000，实际 ${st.counts.authors}`);
    assert.ok(listDynasties().length >= 12);
  });

  it('supports poem search, mingju search, author lookup, and feihua-ling (飞花令)', () => {
    const p = searchPoems({ q: '将进酒', author: '李白', dynasty: '唐', pageSize: 5 });
    assert.ok(p.total >= 1);
    assert.equal(p.items[0].author, '李白');
    assert.ok(!p.items[0].content.includes('一作：'), '异文括号注释应已清洗干净');

    const fh = searchMingju({ char: '月', dynasty: '唐', limit: 10 });
    assert.ok(fh.items.length >= 5);
    assert.ok(fh.items.every(x => x.line.includes('月') && x.dynasty === '唐'));

    const au = searchAuthors({ q: '苏轼', dynasty: '宋' });
    assert.ok(au.total >= 1);
    assert.equal(au.items[0].name, '苏轼');

    const rnd = randomPoetry({ char: '风', maxDynasty: '宋', scope: 'mingju' });
    assert.ok(rnd && rnd.line.includes('风') && rnd.dynastyOrder <= 9);
  });

  it('strictly enforces chronological anti-anachronism guard for historical novels', () => {
    // 1. 楚汉 / 两汉书（韩信）
    const hanBook = { title: '特种兵王韩信，请刘邦退位', genre: '历史脑洞' };
    const hanEra = inferBookMaxDynasty(hanBook);
    assert.equal(hanEra.maxDynasty, '两汉');
    assert.equal(hanEra.maxOrder, 3);
    const hanRec = recommendForScene({
      book: hanBook,
      text: '大军出征北伐，寒冬风雪中将军誓师沙场，决战天下霸业',
      limit: 5,
    });
    assert.ok(hanRec.items.length >= 3);
    assert.ok(hanRec.items.every(x => x.dynastyOrder <= 3), '两汉小说绝不能推荐唐宋明清诗词');

    // 2. 三国书（诸葛亮）
    const sgBook = { title: '诸葛亮：重生三国，皇帝我来当', genre: '历史权谋' };
    const sgEra = inferBookMaxDynasty(sgBook);
    assert.equal(sgEra.maxDynasty, '魏晋');
    const sgRec = recommendForScene({
      book: sgBook,
      text: '朝堂权谋博弈，君臣对酒当歌，筹谋北伐山河',
      limit: 5,
    });
    assert.ok(sgRec.items.length >= 3);
    assert.ok(sgRec.items.every(x => x.dynastyOrder <= 4), '三国小说绝不能推荐唐宋以后诗词');

    // 3. 大宋书（文天祥）
    const songBook = { title: '大宋权相文天祥', genre: '历史权谋' };
    const songRec = recommendForScene({
      book: songBook,
      text: '边塞烽火急报，朝堂议战，明月寒夜誓守江山社稷',
      limit: 5,
    });
    assert.ok(songRec.items.length >= 3);
    assert.ok(songRec.items.every(x => x.dynastyOrder <= 9), '大宋小说绝不能推荐元明清诗词');
  });

  it('builds tasteful, restrained prompt blocks and respects genre/opt-out rules', () => {
    const xianxia = { title: '没钱修仙，只好在宗门开化工厂', genre: '仙侠修真' };
    const pack = buildPoetryPromptSection(xianxia, {
      outlineText: '深夜月下悟道，长剑在手，青云直上问道长生',
      lastTail: '寒灯孤影，剑气破空。',
    });
    assert.ok(pack.promptBlock.includes('古诗词意境参考'));
    assert.ok(pack.promptBlock.includes('宁缺毋滥'));

    // 显式关闭时不注入
    const muted = buildPoetryPromptSection({ ...xianxia, poetry: false }, { outlineText: '明月长剑' });
    assert.equal(muted.promptBlock, '');

    // 纯科幻无古典意象场景不硬凑
    const scifi = { title: '硅基牧场：地球动物园', genre: '科幻末世' };
    const quiet = buildPoetryPromptSection(scifi, {
      outlineText: '核反应堆参数校准，硅基母舰扫描轨道数据。',
      lastTail: '终端显示电压正常。',
    });
    assert.equal(quiet.promptBlock, '');
  });
});
