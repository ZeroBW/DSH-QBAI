#!/usr/bin/env node
/**
 * bili-daily-sync.mjs 的日报解析测试。
 *
 * 为什么单独测这个：值班插件写日报的格式换过一次写法——
 * 首轮是裸的 `标题：…`，后几轮改成 markdown 列表 `- **标题**：…`。
 * 解析器只认前一种时，后几轮的视频会以「有 bv、没标题没理由」的空壳写进
 * scores.json（2026-11-24 实测：5 条空壳，角色简报里只剩最早两条），
 * 而且不报错、日志还写着「已写入 5 条」——所以要有一支测试钉住两种格式。
 */
import assert from 'node:assert/strict';
import { parseReport } from '../plugins/surfcore/scripts/bili-daily-sync.mjs';

let pass = 0;
let fail = 0;
const check = (name, fn) => {
  try {
    fn();
    pass += 1;
    console.log(`  ✓ ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`  ✗ ${name}\n      ${error?.message ?? error}`);
  }
};

console.log('bili-daily-sync 解析：');

// 首轮那种写法：标题/UP 都是裸的
const plain = `## 2026-11-24（首页推荐流 · 第 1 轮）

### BV1FTs867EDG
标题：狂烧60亿Token做GTA6
UP：盒子姬 ｜ 链接：https://www.bilibili.com/video/BV1FTs867EDG
播放：45.4 万 ｜ 12:34
**档位**：值得看
为什么值得：五个模型协作搭一座城。
我的一句话：值得看。

### BV1tj4w6WEsx
标题：30分钟看懂DeepSeek为什么要开源
UP：喵工智能 ｜ 链接：https://www.bilibili.com/video/BV1tj4w6WEsx
**档位**：可以看
为什么值得：拿财报拆开源这笔生意账。
`;

// 后面几轮那种写法：每行都是 markdown 列表项
const listed = `## 2026-11-24（首页推荐流 · 第 2 轮）

### BV1Riak68ECd
- **标题**：【AI大横评】让11家AI做33款游戏
- **UP**：Voidmatrix ｜ **链接**：https://www.bilibili.com/video/BV1Riak68ECd
- **播放**：49.5 万 ｜ 21:16
- **档位**：值得看
- **为什么值得**：11 家模型各做 3 个游戏，无商单。
- **一句话**：缺的是手感。
`;

check('裸格式：解析出 2 条', () => {
  const picks = parseReport(plain);
  assert.equal(picks.length, 2);
  assert.equal(picks[0].bv, 'BV1FTs867EDG');
  assert.equal(picks[0].title, '狂烧60亿Token做GTA6');
  assert.equal(picks[0].tier, '值得看');
  assert.match(picks[0].why, /五个模型协作/);
  assert.equal(picks[0].up, '盒子姬');
  assert.equal(picks[0].url, 'https://www.bilibili.com/video/BV1FTs867EDG');
});

check('列表格式：标题/档位/理由都不为空（这是 2026-11-24 的回归点）', () => {
  const picks = parseReport(listed);
  assert.equal(picks.length, 1);
  const [p] = picks;
  assert.equal(p.bv, 'BV1Riak68ECd');
  assert.equal(p.title, '【AI大横评】让11家AI做33款游戏');
  assert.equal(p.tier, '值得看');
  assert.match(p.why, /11 家模型/);
  assert.equal(p.up, 'Voidmatrix');
  assert.equal(p.url, 'https://www.bilibili.com/video/BV1Riak68ECd');
});

check('混排：两种格式同在一个文件里都能解析', () => {
  const picks = parseReport(`${plain}\n${listed}`);
  assert.equal(picks.length, 3);
  assert.ok(picks.every((p) => p.title && p.why), '每条都要有标题和理由');
});

check('没有 ### 块时返回空数组，不抛错', () => {
  assert.deepEqual(parseReport('就一段说明文字，没有视频块'), []);
  assert.deepEqual(parseReport(''), []);
});

console.log(`\n${pass} 通过，${fail} 失败`);
process.exitCode = fail === 0 ? 0 : 1;
