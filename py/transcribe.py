# /// script
# requires-python = ">=3.10"
# dependencies = ["faster-whisper>=1.0.0"]
# ///
"""
用 faster-whisper 做词级时间戳转写。

用法: uv run transcribe.py <音视频文件> <输出json>
环境变量: WHISPER_MODEL (默认 small), HF_ENDPOINT (国内默认走 hf-mirror)
输出 JSON: { language, duration, words: [{w, s, e}] }
"""
import json
import os
import sys

# 下载源策略：默认国内镜像 hf-mirror 并绕过本地代理（实测代理通道下载会卡死），可用 HF_ENDPOINT 覆盖
os.environ.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
if "hf-mirror.com" in os.environ["HF_ENDPOINT"]:
    os.environ["NO_PROXY"] = os.environ.get("NO_PROXY", "") + ",hf-mirror.com"
    os.environ["no_proxy"] = os.environ.get("no_proxy", "") + ",hf-mirror.com"


def main() -> None:
    if len(sys.argv) != 3:
        print("usage: transcribe.py <media> <out.json>", file=sys.stderr)
        sys.exit(2)
    media, out_path = sys.argv[1], sys.argv[2]

    from faster_whisper import WhisperModel

    model_size = os.environ.get("WHISPER_MODEL", "small")
    # 优先用本地模型目录（py/models/faster-whisper-<size>，从 ModelScope 下载，国内不用翻墙）
    local_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "models", f"faster-whisper-{model_size}")
    model_ref = local_dir if os.path.exists(os.path.join(local_dir, "model.bin")) else model_size
    print(f"loading whisper model: {model_ref}", file=sys.stderr)
    model = WhisperModel(model_ref, device="cpu", compute_type="int8")

    segments, info = model.transcribe(
        media,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters={"min_silence_duration_ms": 300},
        # 引导输出简体中文（whisper 对中文默认可能输出繁体）
        initial_prompt="以下是普通话的简体中文句子。",
    )

    words = []
    for seg in segments:
        for w in seg.words or []:
            token = w.word.strip()
            if token:
                words.append({"w": token, "s": round(w.start, 3), "e": round(w.end, 3)})
        # 让调用方能看到进度
        print(f"transcribed up to {seg.end:.1f}s", file=sys.stderr)

    result = {
        "language": info.language,
        "duration": round(info.duration, 3),
        "words": words,
    }
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(result, f, ensure_ascii=False, indent=1)
    print(f"done: {len(words)} words", file=sys.stderr)


if __name__ == "__main__":
    main()
