#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""video-frames.py —— 把一个视频文件按时长均匀抽 N 帧成 JPEG。

用途：QQ 里收到的视频消息（OneBot `video` 段）桥接先下载到临时文件，再调这个脚本抽帧，
让模型真能"看到"画面，而不是只收到一句 `[视频]`。

为什么用 PyAV 而不是 ffmpeg 命令行：
  本机 PATH 里没有 ffmpeg，而 PyAV 的 wheel 自带 libav* 解码库，
  `pip install av` 就够，不需要用户另外装系统级 ffmpeg。

输出（stdout 一行 JSON，给 Node 侧 JSON.parse）：
  {"ok":true,"duration":12.34,"frames":[{"path":"...","sec":1.5,"width":720,"height":405}]}
  {"ok":false,"error":"..."}   # 退出码 1

用法：
  python video-frames.py <视频文件> [--num 4] [--max-width 720] [--quality 78] [--out-dir DIR]
"""
import argparse
import json
import os
import sys
import tempfile

try:
    sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    sys.stderr.reconfigure(encoding='utf-8', errors='replace')
except Exception:
    pass


def fail(message, code=1):
    print(json.dumps({'ok': False, 'error': str(message)}, ensure_ascii=False))
    sys.exit(code)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('input')
    ap.add_argument('--num', type=int, default=4)
    ap.add_argument('--max-width', type=int, default=720)
    ap.add_argument('--quality', type=int, default=78)
    ap.add_argument('--out-dir', default='')
    args = ap.parse_args()

    src = os.path.abspath(args.input)
    if not os.path.isfile(src):
        fail(f'文件不存在：{src}')

    num = max(1, min(8, args.num))
    out_dir = args.out_dir or tempfile.mkdtemp(prefix='vframes-')
    os.makedirs(out_dir, exist_ok=True)

    try:
        import av
    except ImportError:
        fail('缺少 PyAV：在插件 venv 里执行 pip install av')

    try:
        container = av.open(src)
    except Exception as error:
        fail(f'打不开视频：{error}')

    try:
        stream = next((s for s in container.streams if s.type == 'video'), None)
        if stream is None:
            fail('这个文件里没有视频轨（可能只有音频）')

        # 时长：优先容器总时长，退化到流时长；都拿不到就按 0 处理（只抽第一帧）。
        duration = 0.0
        try:
            if container.duration:
                duration = float(container.duration) / 1_000_000.0
            elif stream.duration and stream.time_base:
                duration = float(stream.duration * stream.time_base)
        except Exception:
            duration = 0.0

        if duration <= 0:
            targets = [0.0]
        else:
            # 均匀取中间点，避免落在片头黑帧/片尾卡点上。
            targets = [duration * (i + 0.5) / num for i in range(num)]

        frames = []
        for index, want in enumerate(targets):
            try:
                container.seek(int(want * 1_000_000), any_frame=False, backward=True)
            except Exception:
                # 某些容器不支持 seek：退回从头顺序读，靠 want 判断（慢但不会炸）。
                pass
            got = None
            for frame in container.decode(stream):
                ftime = float(frame.time) if frame.time is not None else want
                got = (frame, ftime)
                if ftime + 1e-6 >= want:
                    break
            if got is None:
                continue
            frame, ftime = got
            try:
                image = frame.to_image()  # 需要 Pillow
            except Exception as error:
                fail(f'帧转图片失败：{error}')
            if image.width > args.max_width:
                ratio = args.max_width / float(image.width)
                image = image.resize((args.max_width, max(1, int(image.height * ratio))))
            path = os.path.join(out_dir, f'frame-{index}.jpg')
            image.convert('RGB').save(path, 'JPEG', quality=args.quality)
            frames.append({
                'path': path,
                'sec': round(ftime, 2),
                'width': image.width,
                'height': image.height,
            })

        if not frames:
            fail('没能解出任何一帧')
        print(json.dumps({'ok': True, 'duration': round(duration, 2), 'frames': frames}, ensure_ascii=False))
    finally:
        try:
            container.close()
        except Exception:
            pass


if __name__ == '__main__':
    main()
