#!/usr/bin/env bash
# 只读自测：有开发依赖时检查类型和构建，始终通过 Pi 的 jiti 加载入口并校验注册。
# 不启动任何外部 agent、不花模型额度。
set -euo pipefail

W="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT=/tmp/pi-multi-agent-build
export PATH="$W/node_modules/.bin:$PATH"

pj_global() {
	local root hit
	for root in "$HOME/Library/pnpm/global/5/.pnpm" "${XDG_DATA_HOME:-$HOME/.local/share}/pnpm/global/5/.pnpm" "$HOME/.pnpm/global/5/.pnpm"; do
		hit="$(compgen -G "${root}/$1" | tail -1 || true)"
		[ -n "$hit" ] && { printf '%s' "$hit"; return 0; }
	done
	return 0
}

# 全局 tsc 并不能提供项目的类型依赖，普通安装仍可用 Pi 自带的加载器验收。
if [ -x "$W/node_modules/.bin/tsc" ]; then
	TYPEBOX="$(pj_global 'typebox@*/node_modules/typebox')"
	[ -n "$TYPEBOX" ] || { echo "找不到 typebox（Pi 的依赖）"; exit 1; }

	rm -rf "$OUT"
	mkdir -p "$OUT/node_modules"
	ln -sfn "$TYPEBOX" "$OUT/node_modules/typebox"
	printf '{"type":"module"}\n' >"$OUT/package.json"

	echo "== typecheck =="
	(cd "$W" && "$W/node_modules/.bin/tsc" -p tsconfig.json)
	echo ok
	echo "== build =="
	(cd "$W" && "$W/node_modules/.bin/tsc" -p tsconfig.build.json)
	echo ok
else
	echo "跳过类型检查和构建：运行 bash install.sh --with-dev 安装开发依赖后可启用。"
fi

echo "== Pi/jiti source load =="
# Pi 的安装渠道不止 pnpm 一种：volta/npm 全局都在各自的 node_modules 下。
# 只认 pnpm 全局会让"装了 Pi 的机器"也报找不到（公司机实测），所以逐个渠道探测。
PI_LOADER="$(pj_global '@earendil-works+pi-coding-agent@*/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')"
if [ -z "$PI_LOADER" ]; then
	for candidate in \
		"$HOME"/.volta/tools/image/packages/@earendil-works/pi-coding-agent/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js \
		"$(npm root -g 2>/dev/null)/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js" \
		/usr/local/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js \
		/usr/lib/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js; do
		[ -f "$candidate" ] && { PI_LOADER="$candidate"; break; }
	done
fi
[ -n "$PI_LOADER" ] && [ -f "$PI_LOADER" ] || { echo "找不到 Pi 的扩展加载器；检查：npm root -g / volta / pnpm 全局是否装了 @earendil-works/pi-coding-agent"; exit 1; }

SMOKE_PI_LOADER="$PI_LOADER" SMOKE_ROOT="$W" node --input-type=module <<'JS'
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
const { loadExtensions } = await import(pathToFileURL(process.env.SMOKE_PI_LOADER).href);
const root = process.env.SMOKE_ROOT;
const loaded = await loadExtensions([join(root, "extensions/pi-multi-agent.ts")], root);
assert.deepEqual(loaded.errors, []);
assert.equal(loaded.extensions.length, 1);
const ext = loaded.extensions[0];
assert.ok(ext.tools.has("delegate"), "缺少 delegate 工具");
assert.ok(ext.tools.has("codex_job"), "缺少 codex_job 工具");
// codex_answer 只在 PI_CODEX_QUESTIONS=1 时注册（主 agent 的回答通道）。
if (process.env.PI_CODEX_QUESTIONS === "1") {
  assert.ok(ext.tools.has("codex_answer"), "缺少 codex_answer 工具");
  assert.ok(ext.tools.has("ask_user"), "缺少 ask_user 工具");
}
const names = [...ext.commands.keys()].sort();
// 3 个命名空间入口 + 扁平别名。cost / answer 随功能开关条件注册，不能写死进期望值，
// 否则默认配置与开开关的环境会互相对不上（只读核对任务实测发现）。
const expected = [
	"agent", "agent-bin", "agent-cleanup", "agent-mem", "agent-model", "agent-mount", "agent-parallel", "agent-profile", "agent-quota", "agent-setup", "agent-sync-skills", "agent-transport",
	"codex", "codex-answer", "codex-board", "codex-budget", "codex-discuss", "codex-follow", "codex-jobs", "codex-log", "codex-merge", "codex-messages", "codex-open", "codex-orchestration", "codex-resume", "codex-runs", "codex-steer", "codex-tasks", "codex-watch",
	"qoder",
];
// 成本开关已删除（2026-12-13）：codex-cost 恒存在，不再由 PI_CODEX_COST 控制
expected.push("codex-cost");
// 提问通道现在**默认开**（2026-12-10），所以 codex-answer 在默认配置下就存在；
// 只有显式 PI_CODEX_QUESTIONS=0 时才不该出现。
assert.deepEqual(names, expected.sort(), "命令集合应包含 3 个命名空间入口与全部扁平别名");
console.log(`ok: ${ext.tools.size} tools + ${ext.commands.size} commands`);
JS
