#!/usr/bin/env bash
# pi-multi-agent 一键安装 / 更新 / 自检。幂等，可重复执行。
#
#   curl -fsSL https://raw.githubusercontent.com/huzhiwu1/pi-multi-agent/main/install.sh | bash
#   bash install.sh --check        # 只读自检：仓库是否最新、Pi 是否已加载
#   bash install.sh --dry-run      # 只看会做什么，不动手
#   bash install.sh --uninstall    # 从 Pi 卸载（不删仓库、不删 run 数据）
#   bash install.sh --with-dev     # 额外装开发依赖（跑测试用）
#   bash install.sh --fix-legacy   # 把别的包里仍注册 delegate/codex_job 的扩展从它的 package.json 摘掉（带备份）
#
# 覆盖项：PI_MULTI_AGENT_DIR（默认 ~/workspace/pi-multi-agent）、PI_AGENT_DIR（默认 ~/.pi/agent）
set -euo pipefail

REPO_URL="${PI_MULTI_AGENT_REPO:-https://github.com/huzhiwu1/pi-multi-agent.git}"
DIR="${PI_MULTI_AGENT_DIR:-$HOME/workspace/pi-multi-agent}"
AGENT_DIR="${PI_AGENT_DIR:-$HOME/.pi/agent}"
MODE=install
WITH_DEV=0
FIX_LEGACY=0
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
	--fix-legacy) FIX_LEGACY=1 ;;
	-h | --help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
	*) die "未知参数：$1" ;;
	esac
	shift
done

# 装完就把"该默认开"的功能写进 agents.json：功能不该以半成品形态交给用户。
# 只补缺失键，不覆盖用户已有的选择（幂等，可反复跑）。
ensure_feature_defaults() {
	local file="$AGENT_DIR/agents.json"
	node - "$file" <<'JS' 2>/dev/null || warn "跳过功能开关写入（node 不可用或文件不可写）"
const [file] = process.argv.slice(2);
const fs = require("node:fs");
const path = require("node:path");
let cfg = {};
try { cfg = JSON.parse(fs.readFileSync(file, "utf8")); } catch { cfg = {}; }
const before = JSON.stringify(cfg.questions);
if (cfg.questions === undefined) cfg.questions = true;
if (cfg.reportTool === undefined) cfg.reportTool = true;
if (before === JSON.stringify(cfg.questions)) process.exit(0);
fs.mkdirSync(path.dirname(file), { recursive: true });
fs.writeFileSync(file, `${JSON.stringify(cfg, null, 2)}\n`);
console.log("  questions=true / reportTool=true（提问可用 alt+a 或 /codex answer；报告走 MCP submit_report）");
JS
}

say "1) 前置检查"
command -v node >/dev/null || die "缺少 node（Pi 1.7 要求 ≥$MIN_NODE）"
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge "$MIN_NODE" ] || die "node 版本过低（需 ≥$MIN_NODE）"
ok "node $(node -v)"
command -v git >/dev/null || die "缺少 git"
ok "git $(git --version | awk '{print $3}')"
command -v pi >/dev/null || die "缺少 pi：npm i -g @earendil-works/pi-coding-agent"
ok "pi $(pi --version 2>/dev/null || echo '?')"

installed() { pi list 2>/dev/null | grep -Fq "$DIR"; }

# 运行时依赖只有 @earendil-works/pi-durable（编排真相层用），已发布到 npm。
# 它只在编排开关打开时才被惰性导入（入口 → enable.js 是动态 import），所以缺了也不拦；
# 这里只负责「装上」并如实报告——不许像旧版本那样靠软链别人的 Pi 源码或伪造 dist 掩盖。
has_runtime_deps() {
	(cd "$DIR" && node -e "require.resolve('@earendil-works/pi-durable')" >/dev/null 2>&1)
}
ensure_runtime_deps() {
	has_runtime_deps && return 0
	if command -v pnpm >/dev/null; then
		(cd "$DIR" && CI=1 pnpm install --prod --silent --config.confirm-modules-purge=false >/dev/null 2>&1) || true
	elif command -v npm >/dev/null; then
		(cd "$DIR" && npm install --omit=dev --no-audit --no-fund --silent >/dev/null 2>&1) || true
	fi
	has_runtime_deps
}
report_runtime_deps() {
	if has_runtime_deps; then
		ok "pi-durable $(cd "$DIR" && node -p "require('@earendil-works/pi-durable/package.json').version" 2>/dev/null) 已就绪"
	elif ensure_runtime_deps; then
		ok "已安装运行时依赖"
	else
		warn "运行时依赖没装上：delegate / 提问照常可用，只有编排真相层（pi-durable）会不可用"
		echo "    手动修：cd \"$DIR\" && pnpm install --prod"
	fi
}

# 冲突检测：只报告"别的包是否还注册 delegate"，不自动卸载别人的包。
# 为什么不自动清：pi-plan-cost 里还有 plan-quota / plan-review 等在用扩展，
# 整包移除会连带删掉它们；旧桥的正确退场是它自己的 package.json 不再登记 codex.ts。
check_delegate_conflicts() {
	legacy_hits=$(
		pi list 2>/dev/null |
			awk '/^  (\/|\.)/{path=$1} /^    (\/|\.)/{print path; path=""}' |
			sort -u |
			while read -r pkg; do
				[ -d "$pkg" ] && [ -f "$pkg/package.json" ] || continue
				[ "$(cd "$pkg" && pwd -P)" = "$(cd "$DIR" && pwd -P)" ] && continue
				# 只看该包 package.json 里**真正登记**的扩展：仓库里留着旧文件但不再登记，就没有冲突。
				node -e '
					const fs=require("fs"),path=require("path");
					const pkg=process.argv[1];
					let j={}; try{ j=JSON.parse(fs.readFileSync(path.join(pkg,"package.json"),"utf8")); }catch{ process.exit(0); }
					for (const rel of (j.pi&&j.pi.extensions)||[]) {
						try { if (/name:\s*"delegate"/.test(fs.readFileSync(path.join(pkg,rel),"utf8"))) { console.log(pkg); break; } } catch {}
					}
				' "$pkg"
			done
	)
	if [ -n "$legacy_hits" ]; then
		warn "以下已安装的包仍注册 delegate / codex_job，会与本包重名冲突："
		printf '    %s\n' $legacy_hits
		if [ "$FIX_LEGACY" = 1 ]; then
			for pkg in $legacy_hits; do
				node -e '
					const fs=require("fs"),path=require("path");
					const pkg=process.argv[1];
					const file=path.join(pkg,"package.json");
					const j=JSON.parse(fs.readFileSync(file,"utf8"));
					const list=(j.pi&&j.pi.extensions)||[];
					const keep=[];
					for (const rel of list) {
						let drop=false;
						try { drop=/name:\s*"(delegate|codex_job)"/.test(fs.readFileSync(path.join(pkg,rel),"utf8")); } catch {}
						if (!drop) keep.push(rel);
					}
					if (keep.length===list.length) process.exit(0);
					fs.copyFileSync(file, `${file}.bak-${Date.now()}`);
					j.pi.extensions=keep;
					fs.writeFileSync(file, JSON.stringify(j,null,2)+"\n");
					console.log(`  改 ${file}: 摘掉 ${list.length-keep.length} 个注册 delegate/codex_job 的扩展（已备份）`);
				' "$pkg"
			done
			warn "改完需要 /reload 让 Pi 重新加载"
		else
			warn "处理（任选其一）："
			echo "    a) 让那个包的 package.json 不再登记对应扩展"
			echo "    b) 重跑本脚本时加 --fix-legacy（自动摘掉并备份 package.json）"
			echo "    c) pi remove <该包>（会连带移除它的其它扩展）"
		fi
	else
		ok "没有其它包重复注册 delegate"
	fi
}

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
	say "4) 冲突检查"
	check_delegate_conflicts
	say "5) 运行时依赖"
	report_runtime_deps
	say "6) 生效方式"
	echo "   新开会话或 /reload"
	exit 0
	;;

dry)
	say "将执行（dry-run，不做任何改动）"
	echo "  1. $([ -d "$DIR/.git" ] && echo "git pull --ff-only ($DIR)" || echo "git clone $REPO_URL $DIR")"
	echo "  2. pi remove \"$DIR\"（忽略失败）→ pi install \"$DIR\""
	echo "  3. pnpm install --prod（运行时依赖 pi-durable）"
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

check_delegate_conflicts

if [ "$WITH_DEV" = 1 ]; then
	say "4) 开发依赖"
	if command -v pnpm >/dev/null; then
		(cd "$DIR" && CI=true pnpm install --silent >/dev/null 2>&1) && ok "依赖就绪" || warn "依赖安装有告警，继续"
	else
		warn "没有 pnpm，跳过（跑测试需要它）"
	fi
fi

say "4) 功能开关"
ensure_feature_defaults

say "4b) 运行时依赖"
report_runtime_deps

say "完成"
cat <<TIP
  下一步：新开会话或 /reload
  自检：bash install.sh --check
  卸载：bash install.sh --uninstall
  当前 bridge 状态：bash install.sh --check 会同时打印 pi-plan-cost 是否仍在装
TIP