#!/usr/bin/env bash
# `pit` = `pi` + tmux：**参数与语义都跟 pi 原生一致**，唯一区别是跑在 tmux 里。
#
#   pit                  → 跑 `pi`（同目录再开一个新会话，和原生一样），只是在这个目录的 tmux 会话里开一个新窗口
#   pit -c / --resume …  → 原样透传
#   pit -p … / --help …  → 一次性命令，直接跑 pi，不套 tmux
#
# tmux 组织方式：**每个目录一个 tmux 会话，每次 pit 开一个窗口**（一个窗口 = 一个 Pi 会话），
# 会话名复刻 Pi 自己的目录分桶规则（`--<cwd 去首斜杠、/ 与 : 换 ->--`，同 sessions/ 目录名）。
# 想回到某个 Pi：tmux attach -t <会话名>，再用 Ctrl-b n/p 切窗口。
set -uo pipefail
command -v tmux >/dev/null || { echo "没装 tmux：sudo apt install tmux"; exit 1; }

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

# 关键：不用 -A。每次都真的执行 pi（= 同目录新会话），只是放进该目录的 tmux 会话里。
if tmux has-session -t "$SESSION" 2>/dev/null; then
  exec tmux new-window -t "$SESSION" -- pi "$@"
fi
exec tmux new -s "$SESSION" -- pi "$@"
