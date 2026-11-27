// B站互动动作 MCP server（stdio）。由 DSH 的 MCP 客户端 spawn。
//
// 为什么要有它：dsh-bili-scroll 只给了「读」（搜索/字幕/评论/抽帧/收藏夹列表），
// 没有任何写动作 —— 点赞、投币、收藏、三连都做不了。这个 server 只补这几个动作。
//
// 安全边界（故意做窄）：
// - 只能点赞/投币/收藏/三连指定的 BV 号，不接受任意 URL、不接受 up 主操作、不发私信、不评论。
// - 点赞/投币/收藏/三连有每日配额（~/.dsh/surfcore/bili/actions-quota.json），
//   防止一轮值班把账号刷成机器人或被风控。
// - 凭据只读不写：优先用扫码登录写下的 `~/.dsh/bili-duty/bili_credential.json`。
// - 失败一律返回 `{ ok:false, code, error, hint }`，不静默成功（AGENTS.md §1.7）。
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  checkLogin,
  likeVideo,
  coinVideo,
  favoriteVideo,
  tripleVideo,
  listFavoriteFolders,
  quotaSnapshot,
} from './bili-actions.js';

const server = new McpServer({ name: 'bili-actions', version: '0.1.0' });

const bvidSchema = z
  .string()
  .regex(/^BV[0-9A-Za-z]{8,12}$/, 'bvid 形如 BV1FTs867EDG')
  .describe('视频 BV 号，形如 BV1FTs867EDG');

function ok(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
}

function fail(result) {
  return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], isError: true };
}

/** 统一包一层：抛异常也要变成结构化失败，别让模型看到 MCP 崩溃。 */
async function guard(fn) {
  try {
    const result = await fn();
    return result?.ok === false ? fail(result) : ok(result);
  } catch (error) {
    return fail({
      ok: false,
      code: 'bili.internal',
      error: `动作执行失败：${error?.message ?? error}`,
      hint: '把 code 和 error 原文发出来；连续失败先停手',
    });
  }
}

server.tool(
  'bili_like',
  '给一条 B站 视频点赞或取消点赞（在你的账号上真实生效）。适合刷到真的喜欢、真的觉得有价值的视频。注意：点赞是公开行为，看不出「我在研究」，只在真心觉得好时才点。',
  { bvid: bvidSchema, undo: z.boolean().optional().describe('true = 取消点赞，默认 false') },
  async ({ bvid, undo }) => guard(() => likeVideo(bvid, { undo: Boolean(undo) })),
);

server.tool(
  'bili_favorite',
  '把一条 B站 视频收藏进你的收藏夹（默认收藏夹），或取消收藏。收藏是你自己的「想再看一遍」清单，比点赞更私人。',
  {
    bvid: bvidSchema,
    undo: z.boolean().optional().describe('true = 取消收藏，默认 false'),
    folder_id: z.number().int().positive().optional().describe('收藏夹 id；不填用默认收藏夹'),
  },
  async ({ bvid, undo, folder_id }) => guard(() => favoriteVideo(bvid, { undo: Boolean(undo), folderId: folder_id || 0 })),
);

server.tool(
  'bili_coin',
  '给一条 B站 视频投币（1 或 2 个，硬币是稀缺资源）。默认每天最多 3 次，投之前想清楚这条值不值。',
  {
    bvid: bvidSchema,
    count: z.number().int().min(1).max(2).optional().describe('投几个币，1 或 2，默认 1'),
    also_like: z.boolean().optional().describe('同时点赞（select_like），默认 false'),
  },
  async ({ bvid, count, also_like }) =>
    guard(() => coinVideo(bvid, { count: count === 2 ? 2 : 1, alsoLike: Boolean(also_like) })),
);

server.tool(
  'bili_triple',
  '一键三连：点赞 + 投 2 币 + 收藏（分步执行，回报每步结果）。留给「真的被打动了」的那条视频，别当例行公事。',
  { bvid: bvidSchema, folder_id: z.number().int().positive().optional().describe('收藏夹 id；不填用默认收藏夹') },
  async ({ bvid, folder_id }) => guard(() => tripleVideo(bvid, { folderId: folder_id || 0 })),
);

server.tool(
  'bili_favorite_folders',
  '列出你账号里的收藏夹（id / 名字 / 条目数），用于 bili_favorite 指定收藏夹。只读。',
  {},
  async () => guard(() => listFavoriteFolders()),
);

server.tool(
  'bili_action_status',
  '查看 B站 互动动作的登录状态与今日用量（点赞/投币/收藏/三连各用了几次、上限多少）。只读，不产生任何动作。',
  {},
  async () =>
    guard(async () => {
      const login = await checkLogin();
      return { ok: true, login, quota: quotaSnapshot() };
    }),
);

await server.connect(new StdioServerTransport());
