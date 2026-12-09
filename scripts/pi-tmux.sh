#!/usr/bin/env bash
# `pit` = `pi` + tmux：参数原样透传，只在"交互式启动"时套一层 tmux。
#
# 会话名**完全复刻 Pi 自己的会话分桶规则**（Pi 源码 dist/core/session-manager.js:295）：
#   safePath = "--" + resolvePath(cwd).去掉开头斜杠.把 / 和 : 换成 - + "--"
# 所以 `pit` 在某个目录用的 tmux 会话名，和 Pi 在该目录的 session 目录名**是同一个字符串**，
# 不会出现"pi 认为是一个目录、pit 分成两个"的错位。
# 唯一的例外：tmux 不允许会话名里出现 `.` 和 `:`，遇到时替换成 `-`（只影响显示，不影响分组依据）。
#
# 一次性命令（-p / --list-models / --export / --help / install/update/…）与非 TTY 场景直接跑 pi，
# 不经过 tmux —— 那些本来就不开 TUI，塞进 tmux 反而会报 "open terminal failed"。
set -uo pipefail
command -v tmux >/dev/null || { echo "没装 tmux：sudo apt install tmux"; exit 1; }

# 与 Pi 完全一致的目录键（Node 的 process.cwd() 是物理路径，等价 pwd -P）
pi_session_key() {
  local cwd key
  cwd=$(pwd -P)
  key="--${cwd#/}--"
  key=${key//\//-}
  key=${key//:/-}
  printf '%s' "$key"
}

session_name() {
  if [ -n "${PIT_SESSION:-}" ]; then printf '%s' "$PIT_SESSION"; return; fi
  # tmux 的会话名不接受 `.`（Pi 的键里可能有，如 .pi 目录）：替换掉，分组依据仍是完整路径
  pi_session_key | tr '.' '-'
}

oneshot=0
case "${1:-}" in
  install|remove|uninstall|update|list|config|auth|mcp) oneshot=1 ;;
esac
for arg in "$@"; do
  case "$arg" in
    --print|-p|--export|--list-models|--help|-h|--version|-V) oneshot=1 ;;
  esac
done
if [ "$oneshot" -eq 1 ] || [ ! -t 0 ] || [ ! -t 1 ]; then
  exec pi "$@"
fi

SESSION=$(session_name)
if [ "$#" -eq 0 ]; then
  exec tmux new -A -s "$SESSION" -- pi
fi
if tmux has-session -t "$SESSION" 2>/dev/null; then
  exec tmux new-window -t "$SESSION" -- pi "$@"
fi
exec tmux new -s "$SESSION" -- pi "$@"
