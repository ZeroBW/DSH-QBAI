export function parseReport(text) {
  const picks = [];
  let cur = null;
  const flush = () => {
    if (cur) picks.push(cur);
    cur = null;
  };
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    const head = /^###\s+(BV[0-9A-Za-z]{8,12})\b/.exec(line);
    if (/^#{1,6}\s/.test(line)) {
      flush();
      if (head) cur = { bv: head[1], title: '', tier: '', why: '', mine: '', up: '', url: '' };
      continue;
    }
    if (!cur) continue;
    const body = line.replace(/^[-*+]\s+/, '');
    const m = /^(?:\*\*)?([^：*]{1,10})(?:\*\*)?[：:]\s*(.*)$/.exec(body);
    if (!m) continue;
    const key = m[1].trim();
    const value = m[2].trim();
    if (key === '标题') {
      // 有些轮次把 UP、链接和播放量合写在标题行。
      const [title, ...metadata] = value.split(/\s+\/\s+(?=(?:UP|链接|播放量?)[：:])/);
      cur.title = title;
      for (const field of metadata) {
        if (/^UP[：:]/.test(field)) cur.up = field.replace(/^UP[：:]\s*/, '').trim();
        if (/^链接[：:]/.test(field)) cur.url = field.slice(3).trim();
      }
    } else if (key === '档位') cur.tier = value;
    else if (key === '为什么值得') cur.why = value;
    else if (key === '我的一句话' || key === '一句话') cur.mine = value;
    else if (key === '链接') cur.url = value;
    else if (key === 'UP') {
      cur.up = value.split('｜')[0].replace(/^UP[:：]\s*/, '').trim();
      const link = /(https?:\/\/[^\s｜]+)/.exec(value);
      if (link) cur.url = link[1];
    }
  }
  flush();
  return picks;
}
