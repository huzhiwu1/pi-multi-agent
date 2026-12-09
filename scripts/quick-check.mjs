#!/usr/bin/env node
/**
 * 快速闸门：类型 + lint + 注释 + README，不跑测试。
 *
 * 为什么单独要有它：全量测试跑一遍 ~37s，而改一行注释/文案时真正会红的只有这四个闸门。
 * 提交前用 `pnpm run check:fast`，改动逻辑或状态机时再跑 `node scripts/verify-by-name.mjs`。
 * 两条都必须能在 CI 上复现——CI 用的是全量那条。
 */
import { spawnSync } from "node:child_process";

const root = new URL("..", import.meta.url).pathname;
const steps = [
	["类型检查", ["./node_modules/.bin/tsc", "-p", "tsconfig.json"]],
	["lint（只报错）", ["./node_modules/.bin/eslint", "extensions", "--quiet"]],
	["注释守门", ["node", "scripts/check-comments.mjs"]],
	["README 守门", ["node", "scripts/check-readme.mjs"]],
];

let failed = 0;
for (const [label, argv] of steps) {
	const started = Date.now();
	const result = spawnSync(argv[0], argv.slice(1), { cwd: root, stdio: "inherit" });
	const secs = ((Date.now() - started) / 1000).toFixed(1);
	if (result.status === 0) console.log(`✓ ${label}（${secs}s）`);
	else {
		console.error(`✗ ${label}（${secs}s，exit ${result.status}）`);
		failed += 1;
	}
}
if (failed) {
	console.error(`\n${failed} 个闸门未通过。改的是逻辑/状态机时，还要跑 node scripts/verify-by-name.mjs`);
	process.exit(1);
}
console.log("\n闸门全过。改了逻辑或状态机请再跑：node scripts/verify-by-name.mjs（~37s）");
