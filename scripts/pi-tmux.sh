#!/usr/bin/env bash
# `pit` = `pi` + tmux：**参数、退出码、语义都和 pi 原生一致**，唯一区别是跑在 tmux 里。
#
#   pit                  → 跑 `pi`（同目录再开一个新会话，和原生一样），只是放进这个目录的 tmux 会话新窗口
#   pit -c / -r / …      → 原样透传给 pi
#   pit -p … / --help …  → 一次性命令，直接 exec pi，不套 tmux
#   管道/重定向           → 直接 exec pi（tmux 里没法接管道）
#
# tmux 组织方式：**每个目录一个 tmux 会话，每次 pit 开一个窗口**（一个窗口 = 一个 Pi 会话），
# 会话名复刻 Pi 自己的目录分桶规则（`--<cwd 去首斜杠、/ 与 : 换 ->--`，同 sessions/ 目录名）。
# 想回到某个 Pi：tmux attach -t <会话名>，再用 Ctrl-b n/p 切窗口。
#
# 建窗口一律用 `-t "=<会话名>:"`：
#   - 前缀 `=` 强制整名匹配，避免和同名 window 混淆；
#   - 结尾的 `:` 才是「在该会话里取下一个空闲 index」。只写 `-t <会话名>` 时 tmux 会拿
#     **当前 pane 的窗口 index** 当目标 index，于是第二个 pit 报 "create window failed: index 0 in use"。
# 建窗口同样一律 `-c "$PWD"`：不给 -c 时新窗口继承的是 target pane 的 cwd，不是调用者的 cwd。
set -uo pipefail
command -v tmux >/dev/null || { echo "没装 tmux：sudo apt install tmux" >&2; exit 127; }

pi_session_key() {
  local cwd key
  cwd=$(pwd -P)
  key="--${cwd#/}--"
  key=${key//\//-}
  key=${key//:/-}
  printf '%s' "$key"
}
# tmux 会话名不接受 `.`：替换掉，分组依据仍是完整物理路径
SESSION=${PIT_SESSION:-$(pi_session_key | tr '.' '-')}
TARGET="=${SESSION}:"

# 与 pi 原生一致：一次性/非交互用法不进 tmux（进去只会闪一个窗口，也接不了管道）
oneshot=0
if [ ! -t 0 ] || [ ! -t 1 ]; then oneshot=1; fi
case "${1:-}" in
  install|remove|uninstall|update|list|config|auth|mcp) oneshot=1 ;;
esac
for arg in "$@"; do
  case "$arg" in
    --) break ;;
    -p|--print|--mode|--mode=*|--export|--export=*|--list-models|--list-models=*|--help|-h|--version|-v) oneshot=1 ;;
  esac
done
if [ "$oneshot" -eq 1 ]; then exec pi "$@"; fi

# 每次真的执行 pi（= 同目录新会话），只是放进该目录的 tmux 会话里
if tmux has-session -t "=$SESSION" 2>/dev/null; then
  if [ -n "${TMUX:-}" ]; then
    # 已经在 tmux 里：开新窗口，tmux 直接把当前 client 切过去
    exec tmux new-window -t "$TARGET" -c "$PWD" -- pi "$@"
  fi
  # 不在 tmux 里（但会话已存在）：开窗口后 attach 上去，否则 pi 会消失在后台会话里
  tmux new-window -t "$TARGET" -c "$PWD" -- pi "$@"
  exec tmux attach -t "$TARGET"
fi
exec tmux new-session -s "$SESSION" -c "$PWD" -- pi "$@"