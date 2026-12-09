#!/usr/bin/env bash
# `pit` = `pi` + tmux：参数**原样透传**，只在"交互式启动"时套一层 tmux。
#
#   交互式（不带一次性参数）→ tmux 里跑，关窗口/断网不丢会话，回来 `pit` 接回原画面
#   一次性命令（-p / --list-models / --export / --help / install/update/…）→ 直接跑，不经 tmux
#   非 TTY（脚本、管道、CI）→ 直接跑，避免 "open terminal failed"
#
# 会话按目录分（与 pi 按 cwd 的直觉一致）：同目录共用一个会话，不同目录互不干扰。
# 会话管理用 tmux 自己的命令，pit 不发明子命令：
#   tmux ls / tmux kill-session -t <名> / Ctrl-b d（离开但保留）
# 会话名 = 目录名-路径短哈希；想自定义：PIT_SESSION=<名> pit
set -uo pipefail
command -v tmux >/dev/null || { echo "没装 tmux：sudo apt install tmux"; exit 1; }

session_name() {
  if [ -n "${PIT_SESSION:-}" ]; then printf '%s' "$PIT_SESSION"; return; fi
  local base hash
  base=$(basename "$PWD" | tr -c 'A-Za-z0-9_-' '-')
  hash=$(printf '%s' "$PWD" | sha1sum | cut -c1-8)
  printf '%s-%s' "$base" "$hash"
}

# 一次性调用：交给 pi 自己跑，不套 tmux（这些命令本来就不开 TUI）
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
  # 最常见的交互式用法：有会话就接回，没有就新建
  exec tmux new -A -s "$SESSION" -- pi
fi
# 带参数但仍是交互式（--continue / --resume / "某个问题"）：必须真的执行这条命令，不能被 -A 接回旧会话
if tmux has-session -t "$SESSION" 2>/dev/null; then
  exec tmux new-window -t "$SESSION" -- pi "$@"
fi
exec tmux new -s "$SESSION" -- pi "$@"
