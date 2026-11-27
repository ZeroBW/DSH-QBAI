// B站弹幕 protobuf 解析：x/v2/dm/web/seg.so 返回的是 protobuf 二进制，
// 这里手写一个最小解析器把它变成文本，不引入任何依赖。
//
// 弹幕消息结构（官方 DmSegMobileReply）：
//   message DanmakuElem {
//     int64  id       = 1;
//     int32  progress = 2;  // 出现时刻，毫秒
//     int32  mode     = 3;  // 1/2/3 滚动，4 底部，5 顶部
//     int32  fontsize = 4;
//     uint32 color    = 5;
//     string midHash  = 6;
//     string content  = 7;  // 弹幕文字
//     int64  ctime    = 8;
//     int32  weight   = 9;
//   }

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// 读一个 varint
function readVarint(buf, pos) {
  let result = 0;
  let shift = 0;
  while (pos < buf.length) {
    const b = buf[pos++];
    result += (b & 0x7f) * 2 ** shift;
    if ((b & 0x80) === 0) return [result, pos];
    shift += 7;
    if (shift > 63) break;
  }
  throw new Error('varint 越界');
}

// 逐字段扫描 protobuf 消息，返回 {字段号: 值或Buffer}
function parseMessage(buf) {
  const out = {};
  let pos = 0;
  while (pos < buf.length) {
    let key;
    [key, pos] = readVarint(buf, pos);
    const fieldNo = key >>> 3;
    const wireType = key & 7;

    if (wireType === 0) {
      let v;
      [v, pos] = readVarint(buf, pos);
      out[fieldNo] = v;
    } else if (wireType === 2) {
      let len;
      [len, pos] = readVarint(buf, pos);
      out[fieldNo] = buf.subarray(pos, pos + len);
      pos += len;
    } else if (wireType === 5) {
      pos += 4;
    } else if (wireType === 1) {
      pos += 8;
    } else {
      break;
    }
  }
  return out;
}

export function parseDanmaku(buffer) {
  const buf = Buffer.from(buffer);
  const root = parseMessage(buf);
  // 顶层字段 1 是重复的 DanmakuElem
  const elemBuf = root[1];
  if (!elemBuf) return [];

  // 顶层可能有多个 elem，前面 parseMessage 只留了最后一个，
  // 所以这里重新按原始 buffer 逐条扫。
  const items = [];
  let pos = 0;
  while (pos < buf.length) {
    let key;
    try {
      [key, pos] = readVarint(buf, pos);
    } catch {
      break;
    }
    const fieldNo = key >>> 3;
    const wireType = key & 7;
    if (wireType !== 2) break;
    let len;
    [len, pos] = readVarint(buf, pos);
    const slice = buf.subarray(pos, pos + len);
    pos += len;
    if (fieldNo !== 1) continue;
    const m = parseMessage(slice);
    if (m[7]) {
      items.push({
        time: Math.round(((m[2] || 0) / 1000) * 10) / 10, // 秒
        mode: m[3] || 0,
        color: m[5] || 0,
        text: Buffer.from(m[7]).toString('utf8'),
      });
    }
  }
  return items;
}

export async function fetchDanmaku(cid, segmentIndex = 1) {
  const res = await fetch(
    `https://api.bilibili.com/x/v2/dm/web/seg.so?type=1&oid=${cid}&segment_index=${segmentIndex}`,
    { headers: { 'user-agent': UA, referer: 'https://www.bilibili.com/' } },
  );
  if (!res.ok) throw new Error(`弹幕接口 HTTP ${res.status}`);
  const ab = await res.arrayBuffer();
  return parseDanmaku(Buffer.from(ab));
}

// 直接跑：node scripts/bili-danmaku.mjs <bvid>
if (process.argv[1]?.endsWith('bili-danmaku.mjs')) {
  const bvid = process.argv[2] || 'BV1jKsq6cEEP';
  const v = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, {
    headers: { 'user-agent': UA },
  }).then((r) => r.json());
  const cid = v.data.pages[0].cid;
  console.log(`视频：${v.data.title}`);
  console.log(`cid：${cid}`);
  const list = await fetchDanmaku(cid, 1);
  console.log(`第一段弹幕共 ${list.length} 条，前 15 条：`);
  for (const d of list.slice(0, 15)) {
    console.log(`  [${String(d.time).padStart(6)}s] ${d.text}`);
  }
}
