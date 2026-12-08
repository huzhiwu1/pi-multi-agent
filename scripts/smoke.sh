#!/usr/bin/env bash
# 只读自测：typecheck → build → 用 Pi 的 jiti 加载器真实加载入口，校验工具/命令注册。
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

TYPEBOX="$(pj_global 'typebox@*/node_modules/typebox')"
[ -n "$TYPEBOX" ] || { echo "找不到 typebox（Pi 的依赖）"; exit 1; }

rm -rf "$OUT"
mkdir -p "$OUT/node_modules"
ln -sfn "$TYPEBOX" "$OUT/node_modules/typebox"
printf '{"type":"module"}\n' >"$OUT/package.json"

echo "== typecheck ==" && (cd "$W" && tsc -p tsconfig.json) && echo ok
echo "== build ==" && (cd "$W" && tsc -p tsconfig.build.json) && echo ok

echo "== Pi/jiti source load =="
PI_LOADER="$(pj_global '@earendil-works+pi-coding-agent@*/node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js')"
[ -n "$PI_LOADER" ] || { echo "找不到全局 Pi 的扩展加载器（先装 Pi）"; exit 1; }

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
assert.ok(ext.commands.size >= 10, `命令数量 ${ext.commands.size} < 10`);
console.log(`ok: 2 tools + ${ext.commands.size} commands`);
JS