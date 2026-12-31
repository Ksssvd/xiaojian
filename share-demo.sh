#!/bin/bash
# 临时演示：用 Mac 版小剪开一个公网链接（剪口播 + 一句话生成动画视频都能用）。
# 用法：./share-demo.sh        演示完按 Ctrl+C，或直接关掉小剪、关掉终端窗口：链接立刻失效，小剪也一起关掉。
#
# - 演示用单独的一份数据（~/Library/Application Support/小剪-演示），对方看不到你平时剪的视频和对话；
# - 从链接进来的人看不到「设置」、拿不到 Key，也不能读你电脑上的文件；
# - 链接开着的时候，任何拿到链接的人都能用（会消耗你的百炼额度），演示完记得关。

PORT=${PORT:-3210}
DEMO_DATA="${XIAOJIAN_DEMO_DATA:-$HOME/Library/Application Support/小剪-演示}"  # 测试时可指定别的目录
HERE="$(cd "$(dirname "$0")" && pwd)"

# 找小剪：先找装好的，再找刚打包出来的。没有这个记号的是旧版：主人电脑上的文件还能进演示，不能拿来开链接
RULES="xiaojian-demo-rules-2"
APP=""
OLD=""
if [ -n "$XIAOJIAN_APP" ]; then set -- "$XIAOJIAN_APP"  # 测试时可指定要打开的小剪
else set -- "/Applications/小剪.app" "$HOME/Applications/小剪.app" "$HERE/dist/mac-arm64/小剪.app"; fi
for c in "$@"; do
  [ -x "$c/Contents/MacOS/小剪" ] || continue
  if LC_ALL=C grep -aqF "$RULES" "$c/Contents/Resources/app.asar" 2>/dev/null; then APP="$c"; break; fi
  OLD="${OLD:-$c}"
done
if [ -z "$APP" ] && [ -n "$OLD" ]; then
  echo "❌ 没有开始演示：这个小剪是旧版（${OLD}），访客可能看到你电脑上的内容。请先更新小剪再运行。"
  exit 1
fi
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

LOG="$(mktemp -t xiaojian-cpolar)"
APP_PID=""
CPOLAR_PID=""
WATCH_PID=""
# 我们启动的这一组里还有没有进程在跑（已经结束、只等收尾的不算）。
# 组长不是本脚本启动的，说明编号已经被别的程序用了，当作没有，绝不去关
running() {
  [ -n "$1" ] && ps -A -o pid=,ppid=,pgid=,stat= | awk -v g="$1" -v me="$$" '
    $1 == g && $2 != me { other = 1 }
    $3 == g && $4 !~ /^Z/ { n++ }
    END { exit !(n && !other) }'
}
stop() { for g in $CPOLAR_PID $APP_PID; do running "$g" && kill "-$1" -- "-$g" 2>/dev/null; done; }
cleanup() {
  local code=$?
  trap "" INT TERM HUP  # 收尾时再按 Ctrl+C 也要关干净
  trap - EXIT
  exec 2>/dev/null  # 不显示系统报的“某某进程被结束”
  if [ -z "$APP_PID" ]; then rm -f "$LOG"; exit "$code"; fi  # 还没打开小剪就停了：原因上面已经说过
  # 先断链接：小剪一关端口就空出来，链接要是还在，会连到后来占用这个端口的程序上
  [ -n "$WATCH_PID" ] && kill -KILL "$WATCH_PID" 2>/dev/null
  running "$CPOLAR_PID" && kill -KILL -- "-$CPOLAR_PID" 2>/dev/null
  # 客气地请小剪退出，最多等 3 秒。小剪可能弹窗问“修改还没存好”而一直不退；演示内容本来就不留，到时强制关
  stop TERM
  local end=$((SECONDS + 3))
  while [ "$SECONDS" -lt "$end" ] && { running "$CPOLAR_PID" || running "$APP_PID"; }; do sleep 0.2; done
  stop KILL
  end=$((SECONDS + 5))
  while [ "$SECONDS" -lt "$end" ] && { running "$CPOLAR_PID" || running "$APP_PID"; }; do sleep 0.2; done
  rm -f "$LOG"
  if [ -n "$APP_PID" ]; then  # 做到一半的临时文件；目录在启动前已确认是演示专用的
    rm -rf "$DEMO_DATA/workspace/tmp"
    rm -f "$DEMO_DATA/workspace/cache/light/"*.tmp "$DEMO_DATA/workspace/edit/"*.tmp
  fi
  echo ""
  if running "$CPOLAR_PID" || running "$APP_PID"; then
    echo "❌ 没能全部关掉，请在「活动监视器」里结束 cpolar 和演示用的小剪（进程组 $CPOLAR_PID $APP_PID）。"
    exit 1
  fi
  echo "■ 演示已结束：链接已失效，演示用的小剪已关闭。"
  [ "$code" = 1 ] && exit 1  # 没开成
  exit 0
}
trap cleanup EXIT INT TERM HUP
# 占着端口的只有我们打开的小剪，没有别的程序
ours() { [ "$(lsof -nP -t -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | sort -u)" = "$APP_PID" ]; }
need_app() {
  kill -0 "$APP_PID" 2>/dev/null && ours && return
  echo "❌ 演示用的小剪已经关了，或者端口 $PORT 被别的程序占用了，链接没有打开。请重新运行；看日志：$DEMO_DATA/logs/main.log"
  exit 1
}

echo "▶ 正在打开演示用的小剪（${APP}）…"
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
if [ -e "$DEMO_DATA/workspace" ]; then
  if ! rm -rf "$DEMO_DATA/workspace" || [ -e "$DEMO_DATA/workspace" ]; then
    echo "❌ 没有开始演示：上次的内容没能清空，开了链接会被别人看到。请在访达里手动删掉这个文件夹再试：$DEMO_DATA/workspace"
    exit 1
  fi
  echo "▶ 已清空上次演示遗留的素材和对话（百炼 Key 已保留）"
fi
set -m  # 让小剪和 cpolar 各自成组：它们启动的转码等进程都在组里，结束时按组关，不会碰到别的程序
XIAOJIAN_SHARE_PORT="$PORT" XIAOJIAN_USER_DATA="$DEMO_DATA" "$APP/Contents/MacOS/小剪" </dev/null >/dev/null 2>&1 &
APP_PID=$!
set +m
caffeinate -i -w "$APP_PID" &  # 演示期间不让 Mac 因为没人动就休眠；小剪关了它跟着退出
for _ in $(seq 1 40); do
  curl -s --noproxy '*' -o /dev/null "http://127.0.0.1:$PORT/" && break
  kill -0 "$APP_PID" 2>/dev/null || break
  sleep 1
done
if ! curl -s --noproxy '*' -o /dev/null "http://127.0.0.1:$PORT/"; then
  echo "❌ 小剪没启动起来，看日志：$DEMO_DATA/logs/main.log"
  exit 1
fi
need_app

# 第一次用演示数据时还没有 Key：在弹出的小剪窗口里填一次，以后不用再填
if ! grep -q '"DASHSCOPE_API_KEY"' "$DEMO_DATA/config.json" 2>/dev/null; then
  echo ""
  echo "▶ 第一次开演示：请在刚弹出的小剪窗口里填「阿里百炼 API Key」并点保存。"
  read -r -p "  填好后回到这里按回车继续… " _
fi

echo "▶ 正在生成公网链接（cpolar）…"
need_app  # 填 Key 可能花了很久
set -m
env -u https_proxy -u http_proxy -u HTTPS_PROXY -u HTTP_PROXY \
  cpolar http "127.0.0.1:$PORT" -log=stdout -log-level=INFO </dev/null > "$LOG" 2>&1 &
CPOLAR_PID=$!
# 另外盯着：本脚本被强行结束（来不及收尾）时，由它断开链接、关掉小剪；cpolar 自己断了就让本脚本收尾
(
  trap "" HUP INT TERM
  while kill -0 "$$" && kill -0 "$APP_PID" && kill -0 "$CPOLAR_PID"; do sleep 0.5; done
  kill -KILL -- "-$CPOLAR_PID"
  kill -TERM "$$" && exit  # 脚本还在：让它自己收尾
  kill -TERM -- "-$APP_PID" && sleep 3
  kill -KILL -- "-$APP_PID"
) </dev/null >/dev/null 2>&1 &
WATCH_PID=$!
set +m
URL=""
for _ in $(seq 1 30); do
  URL=$(grep -oE 'https://[A-Za-z0-9.-]+\.cpolar\.[a-z]+' "$LOG" | head -1)
  [ -n "$URL" ] && break
  kill -0 "$APP_PID" 2>/dev/null || break
  sleep 1
done
need_app
if [ -z "$URL" ]; then
  echo "❌ cpolar 没给出链接，最后几行日志："
  tail -5 "$LOG"
  exit 1
fi

echo ""
echo "================================================================"
echo "  演示链接：$URL"
echo "  把这个链接发给对方，用电脑浏览器打开。同一时间只给一个人用：同时打开的人看得到彼此的视频和对话。"
echo "  这台 Mac 别合盖、别断网；换下一个人之前，先 Ctrl+C 再重新运行，会清空上一位的内容。"
echo "  演示结束按 Ctrl+C，或者直接关掉小剪、关掉这个终端窗口，链接都会立刻失效。"
echo "================================================================"
wait "$APP_PID" 2>/dev/null  # 小剪一关（关窗口、崩溃、被强制退出）马上往下走，由收尾断开链接
echo ""
echo "▶ 演示用的小剪已经关了，正在断开链接…"
