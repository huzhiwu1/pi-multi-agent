#!/usr/bin/env bash
# pi-multi-agent 一键安装 / 更新 / 自检。幂等，可重复执行。
#
#   curl -fsSL https://raw.githubusercontent.com/huzhiwu1/pi-multi-agent/main/install.sh | bash
#   bash install.sh --check        # 只读自检：仓库是否最新、Pi 是否已加载
#   bash install.sh --dry-run      # 只看会做什么，不动手
#   bash install.sh --uninstall    # 从 Pi 卸载（不删仓库、不删 run 数据）
#   bash install.sh --with-dev     # 额外装开发依赖（跑测试用）
#
# 覆盖项：PI_MULTI_AGENT_DIR（默认 ~/workspace/pi-multi-agent）、PI_AGENT_DIR（默认 ~/.pi/agent）
set -euo pipefail

REPO_URL="${PI_MULTI_AGENT_REPO:-https://github.com/huzhiwu1/pi-multi-agent.git}"
DIR="${PI_MULTI_AGENT_DIR:-$HOME/workspace/pi-multi-agent}"
AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
MODE=install
WITH_DEV=0
MIN_NODE=22

say() { printf '\n\033[1m== %s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗ %s\033[0m\n' "$*"; exit 1; }

while [ $# -gt 0 ]; do
	case "$1" in
	--check) MODE=check ;;
	--dry-run) MODE=dry ;;
	--uninstall) MODE=uninstall ;;
	--with-dev) WITH_DEV=1 ;;
	-h | --help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	*) die "未知参数：$1" ;;
	esac
	shift
done

say "1) 前置检查"
command -v node >/dev/null || die "缺少 node（Pi 1.7 要求 ≥$MIN_NODE）"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge "$MIN_NODE" ] || die "node 版本过低（需 ≥$MIN_NODE）"
ok "node $(node -v)"
command -v git >/dev/null || die "缺少 git"
ok "git $(git --version | awk '{print $3}')"
command -v pi >/dev/null || die "缺少 pi：npm i -g @earendil-works/pi-coding-agent"
ok "pi $(pi --version 2>/dev/null || echo '?')"

installed() { pi list 2>/dev/null | grep -Fq "$DIR"; }

case "$MODE" in
check)
	say "2) 仓库"
	[ -d "$DIR/.git" ] || die "未安装：找不到 $DIR（跑一次 install.sh）"
	ok "仓库 $DIR @ $(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || echo '?')"
	if git -C "$DIR" rev-parse --abbrev-ref '@{u}' >/dev/null 2>&1; then
		git -C "$DIR" fetch -q origin || warn "fetch 失败（离线？）"
		[ "$(git -C "$DIR" rev-parse --short HEAD)" = "$(git -C "$DIR" rev-parse --short '@{u}')" ] \
			&& ok "与上游一致" || warn "落后/领先上游：git -C $DIR pull --rebase --autostash"
	else
		warn "没有上游分支信息"
	fi
	say "3) Pi 是否加载"
	installed && ok "Pi 已加载本包" || die "Pi 未加载：跑 bash install.sh"
	say "4) 生效方式"
	echo "   新开会话或 /reload；改动会同时影响 pi-plan-cost 里的旧桥（见 M1.8）"
	exit 0
	;;

dry)
	say "将执行（dry-run，不做任何改动）"
	echo "  1. $([ -d "$DIR/.git" ] && echo "git pull --ff-only ($DIR)" || echo "git clone $REPO_URL $DIR")"
	echo "  2. pi remove \"$DIR\"（忽略失败）→ pi install \"$DIR\""
	[ "$WITH_DEV" = 1 ] && echo "  3. CI=true pnpm install（开发依赖）"
	echo "  4. 自检：pi list 含 $DIR"
	exit 0
	;;

uninstall)
	say "卸载"
	installed || { warn "Pi 里没有 $DIR，无需卸载"; exit 0; }
	pi remove "$DIR" >/dev/null 2>&1 || die "pi remove 失败"
	ok "已从 Pi 卸载（仓库与 ~/.pi/agent/codex-runs 保留）"
	exit 0
	;;
esac

say "2) 取代码"
if [ -d "$DIR/.git" ]; then
	ok "已存在：$DIR"
	git -C "$DIR" pull --ff-only >/dev/null 2>&1 && ok "已更新到最新" || warn "pull 失败（本地有改动？），继续用当前代码"
else
	mkdir -p "$(dirname "$DIR")"
	git clone "$REPO_URL" "$DIR" >/dev/null 2>&1 && ok "已 clone 到 $DIR" || die "clone 失败：$REPO_URL"
fi

say "3) 注册到 Pi"
# 先 remove 再 install：同一个路径重复 install 会产生重复条目
pi remove "$DIR" >/dev/null 2>&1 || true
pi install "$DIR" >/dev/null 2>&1 || die "pi install 失败：单独执行 pi install \"$DIR\" 看输出"
installed && ok "Pi 已加载本包" || die "install 后 pi list 仍看不到 $DIR"

# 与 pi-plan-cost 的旧桥冲突提醒（M1.8 未完成前两个包都会注册 delegate）
if pi list 2>/dev/null | grep -Fq "pi-plan-cost"; then
	warn "pi-plan-cost 仍在 pi list 里：只要它的 package.json 不再登记 codex.ts，就不会重名注册 delegate"
fi

if [ "$WITH_DEV" = 1 ]; then
	say "4) 开发依赖"
	if command -v pnpm >/dev/null; then
		(cd "$DIR" && CI=true pnpm install --silent >/dev/null 2>&1) && ok "依赖就绪" || warn "依赖安装有告警，继续"
	else
		warn "没有 pnpm，跳过（跑测试需要它）"
	fi
fi

say "完成"
cat <<TIP
  下一步：新开会话或 /reload
  自检：bash install.sh --check
  卸载：bash install.sh --uninstall
  当前 bridge 状态：bash install.sh --check 会同时打印 pi-plan-cost 是否仍在装
TIP