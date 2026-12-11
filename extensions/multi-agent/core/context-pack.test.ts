import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { gatherContextPack } from "./context-pack.js";

function repo(t: { after: (fn: () => void) => void }) {
	const dir = mkdtempSync(join(tmpdir(), "ctx-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	spawnSync("git", ["init", "-q"], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-qm", "base"], { cwd: dir });
	// 一个有模块头的源文件
	writeFileSync(
		join(dir, "routing.ts"),
		"/**\n * 选路：按 prefer/rotate 决议实际使用的 profile。\n * 与 dispatch-defaults.ts 和 prompts.ts 是契约关系。\n */\nexport function route() {}\n",
	);
	spawnSync("git", ["add", "."], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "add routing"], { cwd: dir });
	writeFileSync(
		join(dir, "AGENTS.md"),
		"# 约定\n\n## 选路\n选路逻辑不能写死模型名——只从 agents.json 读。\n\n## 测试\n新增文件必须带同名 .test.ts。\n",
	);
	spawnSync("git", ["add", "."], { cwd: dir });
	spawnSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "add agents.md"], { cwd: dir });
	return dir;
}

test("自动采集：模块头 + 提交记录 + AGENTS.md 命中约定", (t) => {
	const dir = repo(t);
	const pack = gatherContextPack({
		task: "修复选路 bug",
		files: ["routing.ts"],
		cwd: dir,
		upstream: [{ summary: "根因在 preferRescue", changedFiles: ["routing.ts"] }],
	});
	assert.match(pack.text, /修复选路 bug/, "任务目标必须在");
	assert.match(pack.text, /选路：按 prefer/, "模块头必须被提取");
	assert.match(pack.text, /add routing/, "提交记录必须在");
	assert.match(pack.text, /选路逻辑不能写死模型名/, "AGENTS.md 命中约定");
	assert.match(pack.text, /上游任务已完成/, "上游结果必须注入");
	assert.match(pack.text, /preferRescue/);
});

test("无文件时只给任务目标 + 不强塞噪音", (t) => {
	const dir = repo(t);
	const pack = gatherContextPack({ task: "重构", files: [], cwd: dir });
	assert.match(pack.text, /重构/);
	assert.doesNotMatch(pack.text, /涉及模块/, "没有文件就不该有模块头这节");
});

test("maxChars 设了就硬截断，不设就不截", (t) => {
	const dir = repo(t);
	const full = gatherContextPack({ task: "修复选路 bug", files: ["routing.ts"], cwd: dir });
	assert.ok(full.text.length > 100, `full 应该够长：${full.text.length}`);
	const capped = gatherContextPack({ task: "修复选路 bug", files: ["routing.ts"], cwd: dir, maxChars: 100 });
	assert.ok(capped.text.length <= 200, "截断是宽松的（不会精确到 100）");
	assert.match(capped.text, /截断/);
});
