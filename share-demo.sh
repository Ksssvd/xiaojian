#!/bin/bash
# 临时演示：用 Mac 版小剪开一个公网链接（剪口播 + 一句话生成动画视频都能用）。
# 用法：./share-demo.sh        演示完按 Ctrl+C：链接立刻失效，演示用的小剪也一起关掉。
#
# - 演示用单独的一份数据（~/Library/Application Support/小剪-演示），对方看不到你平时剪的视频和对话；
# - 从链接进来的人看不到「设置」、拿不到 Key，也不能读你电脑上的文件；
# - 链接开着的时候，任何拿到链接的人都能用（会消耗你的百炼额度），演示完记得关。

PORT=${PORT:-3210}
DEMO_DATA="${XIAOJIAN_DEMO_DATA:-$HOME/Library/Application Support/小剪-演示}"  # 测试时可指定别的目录
HERE="$(cd "$(dirname "$0")" && pwd)"
LOG="$(mktemp -t xiaojian-cpolar)"

# 找小剪：先找装好的，再找刚打包出来的
APP="${XIAOJIAN_APP:-}"  # 测试时可指定要打开的小剪
[ -n "$APP" ] || for c in "/Applications/小剪.app" "$HOME/Applications/小剪.app" "$HERE/dist/mac-arm64/小剪.app"; do
  if [ -x "$c/Contents/MacOS/小剪" ]; then APP="$c"; break; fi
done
if [ -z "$APP" ]; then
  echo "❌ 没找到小剪。先把 dist 里的 Xiaojian-*.dmg 装到「应用程序」，或先打包：npm run dist"
  exit 1
fi
if ! command -v cpolar >/dev/null || [ ! -f "$HOME/.cpolar/cpolar.yml" ]; then
  echo "❌ 没找到 cpolar 或它的账号配置（~/.cpolar/cpolar.yml）"
  exit 1
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "❌ 端口 $PORT 被占用：可能已经开着一个演示，或者网页版小剪（npm start）还在运行。先关掉再试。"
  exit 1
fi

APP_PID=""
CPOLAR_PID=""
cleanup() {
  trap - EXIT INT TERM
  [ -n "$CPOLAR_PID" ] && kill "$CPOLAR_PID" 2>/dev/null
  [ -n "$APP_PID" ] && kill "$APP_PID" 2>/dev/null
  rm -f "$LOG"
  echo ""
  echo "■ 演示已结束：链接已失效，演示用的小剪已关闭。"
  exit 0
}
trap cleanup EXIT INT TERM

echo "▶ 正在打开演示用的小剪（$APP）…"
REAL_DATA="$HOME/Library/Application Support/小剪"
if [ -L "$DEMO_DATA" ] || [ -L "$DEMO_DATA/workspace" ]; then
  echo "❌ 拒绝启动：演示数据目录或其 workspace 不得是软链接"
  exit 1
fi
RESOLVED_DEMO="$(cd -P "$(dirname "$DEMO_DATA")" 2>/dev/null && pwd -P)/$(basename "$DEMO_DATA")"
RESOLVED_REAL="$(cd -P "$(dirname "$REAL_DATA")" 2>/dev/null && pwd -P)/$(basename "$REAL_DATA")"
if [ "$RESOLVED_DEMO" = "$RESOLVED_REAL" ]; then
  echo "❌ 拒绝启动：XIAOJIAN_DEMO_DATA 不能指向日常使用的小剪数据目录（$REAL_DATA）"
  exit 1
fi
if [ ! -d "$DEMO_DATA" ]; then
  mkdir -p "$DEMO_DATA"
  touch "$DEMO_DATA/.xiaojian-demo"
elif [ ! -f "$DEMO_DATA/.xiaojian-demo" ]; then
  # 兼容之前已用默认演示目录启动过的情况：仅对默认目录自动补打标记，其他陌生目录拒绝清理
  if [ "$DEMO_DATA" = "$HOME/Library/Application Support/小剪-演示" ]; then
    touch "$DEMO_DATA/.xiaojian-demo"
  else
    echo "❌ 拒绝清空：$DEMO_DATA 缺少 .xiaojian-demo 标记，请使用空目录或默认演示目录"
    exit 1
  fi
fi
# 每次开演示前清空上次访客上传的素材、剪辑产物和对话，只保留 config.json（百炼 Key）和 logs
if [ -d "$DEMO_DATA/workspace" ]; then
  rm -rf "$DEMO_DATA/workspace"
  echo "▶ 已清空上次演示遗留的素材和对话（百炼 Key 已保留）"
fi
XIAOJIAN_SHARE_PORT="$PORT" XIAOJIAN_USER_DATA="$DEMO_DATA" "$APP/Contents/MacOS/小剪" >/dev/null 2>&1 &
APP_PID=$!
for _ in $(seq 1 40); do
  curl -s --noproxy '*' -o /dev/null "http://127.0.0.1:$PORT/" && break
  sleep 1
done
if ! curl -s --noproxy '*' -o /dev/null "http://127.0.0.1:$PORT/"; then
  echo "❌ 小剪没启动起来，看日志：$DEMO_DATA/logs/main.log"
  exit 1
fi
if ! grep -q '分享模式' "$DEMO_DATA/logs/main.log" 2>/dev/null; then
  echo "❌ 装的小剪版本太旧，不支持演示模式。请装 dist 里最新的 Xiaojian-*.dmg（0.2.1 及以上）"
  exit 1
fi

# 第一次用演示数据时还没有 Key：在弹出的小剪窗口里填一次，以后不用再填
if ! grep -q '"DASHSCOPE_API_KEY"' "$DEMO_DATA/config.json" 2>/dev/null; then
  echo ""
  echo "▶ 第一次开演示：请在刚弹出的小剪窗口里填「阿里百炼 API Key」并点保存。"
  read -r -p "  填好后回到这里按回车继续… " _
fi

echo "▶ 正在生成公网链接（cpolar）…"
env -u https_proxy -u http_proxy -u HTTPS_PROXY -u HTTP_PROXY \
  cpolar http "$PORT" -log=stdout -log-level=INFO > "$LOG" 2>&1 &
CPOLAR_PID=$!
URL=""
for _ in $(seq 1 30); do
  URL=$(grep -oE 'https://[A-Za-z0-9.-]+\.cpolar\.[a-z]+' "$LOG" | head -1)
  [ -n "$URL" ] && break
  sleep 1
done
if [ -z "$URL" ]; then
  echo "❌ cpolar 没给出链接，最后几行日志："
  tail -5 "$LOG"
  exit 1
fi

echo ""
echo "================================================================"
echo "  演示链接：$URL"
echo "  把这个链接发给对方，用电脑浏览器打开。"
echo "  演示结束按 Ctrl+C，链接立刻失效。"
echo "================================================================"
wait "$CPOLAR_PID"
