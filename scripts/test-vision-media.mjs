// 视觉/图片链路自检脚本：
// 1. 校验配置默认模型为 DeepSeek-V4-Flash-Vision-Exp
// 2. 校验 safe-fetch 的 SSRF 防护（本机地址应被拒绝）
// 3. 若桥接运行中，校验 /api/images/message 端点可用（用二代 agent token）
// 运行：node scripts/test-vision-media.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { safeFetchBuffer } from '../src/safe-fetch.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function readJson(file) {
  let text = fs.readFileSync(file, 'utf8');
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  return JSON.parse(text);
}

const config = readJson(path.join(ROOT, 'config.example.json'));
let passed = 0;
let failed = 0;

function check(name, cond, extra = '') {
  if (cond) {
    passed += 1;
    console.log(`✅ ${name}${extra ? ' — ' + extra : ''}`);
  } else {
    failed += 1;
    console.error(`❌ ${name}${extra ? ' — ' + extra : ''}`);
  }
}

// 1. 配置
// 多模态模型清单：DSH 0.1.5 的 llm-deepseek 里声明 inputModalities 含 image 的模型。
// deepseek-flash（DeepSeek-V41-Flash）是当前默认；deepseek-v4-flash-vision-exp 为历史默认。
const MULTIMODAL_MODELS = ['deepseek-flash', 'deepseek-v4-flash-vision-exp'];
check('config.dsh.model 为多模态模型', MULTIMODAL_MODELS.includes(config.dsh?.model), `当前 ${config.dsh?.model}`);
// 这里**不钉死 max**：reasoningEffort 是用户在设置里随时会改的值（2026-11-25 就被改成 low，
// 于是这条断言在没动任何代码的情况下变红）。只钉「是个合法档位」，非法/丢失才算回归。
const EFFORT_LEVELS = ['low', 'medium', 'high', 'max'];
check('config.dsh.reasoningEffort 是合法档位', EFFORT_LEVELS.includes(config.dsh?.reasoningEffort), `当前 ${config.dsh?.reasoningEffort}`);
check('config.socialV2.tools.getImages 默认开启', config.socialV2?.tools?.getImages !== false);

// 2. safe-fetch SSRF
try {
  await safeFetchBuffer('http://127.0.0.1/');
  check('safe-fetch 拒绝本机地址', false, '未抛出异常');
} catch (error) {
  check('safe-fetch 拒绝本机地址', /内网|本机|禁止/.test(String(error?.message ?? error)), error?.message);
}

// 3. 桥接端点（可选）
const consoleTokenFile = path.join(ROOT, 'state', 'console-token');
const socialV2File = path.join(ROOT, 'state', 'social-v2.json');
if (process.env.QQ_BRIDGE_TEST_LIVE === '1' && fs.existsSync(consoleTokenFile) && fs.existsSync(socialV2File)) {
  try {
    // 桥接的判据是「config.json 里配了 consoleToken 就只认它」（src/bridge.js tokenValid），
    // state/console-token 只在没配时才生效。这里必须按同样顺序取，否则会拿错令牌吃 401。
    const liveConfig = readJson(path.join(ROOT, 'config.json'));
    const consoleToken = String(liveConfig.consoleToken || '').trim()
      || fs.readFileSync(consoleTokenFile, 'utf8').trim();
    const social = JSON.parse(fs.readFileSync(socialV2File, 'utf8'));
    const conv = social?.conversations ? Object.entries(social.conversations)[0] : null;
    if (conv) {
      const [key, st] = conv;
      const agentToken = st?.agentToken;
      const messageId = st?.recentMessages?.find((m) => m && !m.isSelf)?.messageId || st?.recentMessages?.[0]?.messageId;
      if (agentToken && messageId) {
        const url = `http://127.0.0.1:${liveConfig.consolePort || 3100}/api/images/message?key=${encodeURIComponent(key)}&messageId=${encodeURIComponent(String(messageId))}`;
        const res = await fetch(url, { headers: { 'x-agent-token': agentToken, 'x-console-token': consoleToken }, signal: AbortSignal.timeout(10000) });
        const body = await res.json().catch(() => ({}));
        check('桥接 /api/images/message 端点可访问', res.ok === true && body.ok === true, `HTTP ${res.status}`);
      } else {
        console.log('⚠️ 跳过桥接端点检查：没有可用 agentToken/messageId');
      }
    }
  } catch (error) {
    console.log(`⚠️ 桥接端点检查跳过：${error?.message ?? error}`);
  }
} else {
  console.log('⚠️ 跳过桥接端点检查：未启用在线检查，或本机缺少桥接状态');
}

// 4. QQ 视频抽帧（可选：需要 PyAV）
// 为什么要连着测：抽帧失败在 QQ 里只会变成一句「[视频]（没能抽帧：…）」，
// 不主动跑一次测试的话，装没装对 PyAV 要等用户发视频才发现。
const FRAMES_SCRIPT = path.join(ROOT, 'plugins', 'surfcore', 'tools', 'video-frames.py');
check('tools/video-frames.py 存在', fs.existsSync(FRAMES_SCRIPT), FRAMES_SCRIPT);
const DSH_HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PY_CANDIDATES = [
  path.join(DSH_HOME, 'bili-duty', '.venv', 'Scripts', 'python.exe'),
  path.join(DSH_HOME, 'bili-duty', '.venv', 'bin', 'python')
];
const PY = PY_CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch { return false; } })
  || (process.platform === 'win32' ? 'python' : 'python3');
const probe = spawnSync(PY, ['-c', 'import av; print(av.__version__)'], { encoding: 'utf8', timeout: 30000 });
if (probe.error || probe.status !== 0) {
  console.log(`⚠️ 跳过视频抽帧检查：${PY} 没有 PyAV（pip install av 后才会跑）`);
} else {
  check('PyAV 可用', true, `av ${String(probe.stdout || '').trim()} · ${PY}`);
  // 现造一个 2 秒的测试视频，再让抽帧脚本解它 —— 只验证「能解码、能写出 JPEG」，
  // 不依赖网络、不依赖用户真发视频。
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-video-test-'));
  const sample = path.join(tmp, 'sample.mp4');
  const gen = spawnSync(PY, ['-c', [
    'import av, sys',
    'from PIL import Image',
    'w, h, n = 320, 180, 20',
    'c = av.open(sys.argv[1], mode="w")',
    's = c.add_stream("mpeg4", rate=10)',
    's.width, s.height, s.pix_fmt = w, h, "yuv420p"',
    'for i in range(n):',
    '    img = Image.new("RGB", (w, h), ((i * 12) % 256, 60, 200 - (i * 6) % 150))',
    '    f = av.VideoFrame.from_image(img)',
    '    for pkt in s.encode(f): c.mux(pkt)',
    'for pkt in s.encode(): c.mux(pkt)',
    'c.close()'
  ].join('\n'), sample], { encoding: 'utf8', timeout: 60000 });
  if (gen.status !== 0) {
    console.log(`⚠️ 跳过抽帧检查：造测试视频失败 ${String(gen.stderr || '').slice(0, 200)}`);
  } else {
    const run = spawnSync(PY, [FRAMES_SCRIPT, sample, '--num', '3'], { encoding: 'utf8', timeout: 60000 });
    let parsed = null;
    try { parsed = JSON.parse(String(run.stdout || '').trim().split(/\r?\n/).filter(Boolean).pop() || ''); } catch { parsed = null; }
    check('抽帧脚本返回 JSON', Boolean(parsed));
    check('抽帧成功', parsed?.ok === true, parsed?.error ? String(parsed.error) : '');
    check('抽到 3 帧', parsed?.frames?.length === 3, `实际 ${parsed?.frames?.length ?? 0}`);
    const jpeg = parsed?.frames?.[0]?.path
      ? (() => { try { const b = fs.readFileSync(parsed.frames[0].path); return b[0] === 0xff && b[1] === 0xd8; } catch { return false; } })()
      : false;
    check('帧是合法 JPEG', jpeg);
    check('抽帧报告了时长', Number(parsed?.duration) > 0, `${parsed?.duration ?? 0}s`);
  }
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 临时目录清不掉无所谓 */ }
}

console.log(`\n结果：${passed} 通过，${failed} 失败`);
process.exit(failed > 0 ? 1 : 0);
