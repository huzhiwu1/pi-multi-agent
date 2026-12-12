import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { buildArgv } from "./argv.js";

// qoder 的 -m / --reasoning-effort 现在是可选的：空字符串 = 不传（沿用 CLI 自身配置）
function modelFlags(model: string, effort: string): string[] {
	return [...(model ? ["-m", model] : []), ...(effort ? ["--reasoning-effort", effort] : [])];
}
import { AGENT_DIR, QODER_EFFORT, QODER_MODEL } from "./config.js";
import type { ArgvCfg } from "./types.js";

const base: ArgvCfg = {
	cwd: "/repo with spaces",
	sandboxKey: "workspace",
	sandboxMode: "workspace-write",
	runDir: "/tmp/run",
	prompt: "do this\nexactly",
	worktree: false,
};
test("codex fresh invocation keeps cwd, sandbox, model, effort and output schema", () => {
	assert.deepEqual(buildArgv("codex", { ...base, model: "model", effort: "high", outputSchema: "/tmp/schema.json" }), {
		argv: [
			"-a",
			"never",
			"exec",
			"-C",
			base.cwd,
			"-s",
			"workspace-write",
			"--add-dir",
			base.cwd,
			"--json",
			"--skip-git-repo-check",
			"--output-schema",
			"/tmp/schema.json",
			"-o",
			"/tmp/run/last.md",
			"-m",
			"model",
			"-c",
			'model_reasoning_effort="high"',
			"-",
		],
		promptViaStdin: true,
	});
});
test("codex read-only does not add a writable directory", () => {
	const { argv } = buildArgv("codex", { ...base, sandboxKey: "read", sandboxMode: "read-only" });
	assert.equal(argv.includes("--add-dir"), false);
	assert.ok(argv.includes("-C"));
});
test("codex resume 也带 -C/-s：sandbox 不再静默沿用上一轮（plan 的 read-only 带进实现阶段）", () => {
	assert.deepEqual(buildArgv("codex", { ...base, resumeThread: "thread", outputSchema: "/schema" }).argv, [
		"-a",
		"never",
		"exec",
		"-C",
		base.cwd,
		"-s",
		"workspace-write",
		"--add-dir",
		base.cwd,
		"resume",
		"thread",
		"--json",
		"--skip-git-repo-check",
		"--output-schema",
		"/schema",
		"-o",
		"/tmp/run/last.md",
		"-",
	]);
});
test("codex fork takes precedence over resume and restores cwd and sandbox", () => {
	const { argv } = buildArgv("codex", { ...base, resumeThread: "old", forkFrom: "fork", outputSchema: "/schema" });
	// -C/-s 必须在 fork 之前（exec 级选项），fork 之后不接任何执行级开关
	assert.deepEqual(argv.slice(0, 7), ["-a", "never", "exec", "-C", base.cwd, "-s", "workspace-write"]);
	assert.ok(argv.indexOf("fork") < argv.indexOf("--json"));
	assert.ok(argv.includes("--output-schema"));
});
for (const [sandboxKey, mode] of [
	["read", "dont_ask"],
	// 写任务走 yolo：accept_edits 在无 TTY 下遇到"要不要执行命令"会停住
	["workspace", "bypass_permissions"],
	["full", "bypass_permissions"],
]) {
	test(`qoder ${sandboxKey} maps permissions and uses positional prompt`, () => {
		const result = buildArgv("qoder", { ...base, sandboxKey });
		assert.deepEqual(result, {
			argv: [
				"-p",
				"-o",
				"stream-json",
				"--permission-mode",
				mode,
				"-w",
				base.cwd,
				...(mode === "bypass_permissions" ? ["--dangerously-skip-permissions"] : []),
				// 只在显式档位（env/任务/profile）非空时才出现；默认交给 qoder 自身 settings.json
				...modelFlags(QODER_MODEL, QODER_EFFORT),
				"--add-dir",
				base.cwd,
				// brief 在 runDir（workspace 外）：qoder 的 dont_ask 拒绝越界读，必须显式加进来
				"--add-dir",
				base.runDir,
				base.prompt,
			],
			promptViaStdin: false,
		});
	});
}
test("qoder resume and profile flags ignore codex-only fork and output schema", () => {
	assert.deepEqual(
		buildArgv("qoder", {
			...base,
			resumeThread: "session",
			forkFrom: "ignored",
			outputSchema: "/ignored",
			configDir: "/account",
			model: "custom",
			effort: "low",
		}),
		{
			argv: [
				"-p",
				"-o",
				"stream-json",
				"--permission-mode",
				"bypass_permissions",
				"-w",
				base.cwd,
				"--config-dir",
				"/account",
				"--dangerously-skip-permissions",
				"-r",
				"session",
				"-m",
				"custom",
				"--reasoning-effort",
				"low",
				"--add-dir",
				base.cwd,
				"--add-dir",
				base.runDir,
				base.prompt,
			],
			promptViaStdin: false,
		},
	);
});

test("additional write roots stay before Codex resume and are omitted from read-only attempts", () => {
	const roots = ["/repo/shared", base.cwd, "/repo/shared"];
	const writable = buildArgv("codex", { ...base, roots, resumeThread: "thread" }).argv;
	assert.deepEqual(writable.slice(writable.indexOf("--add-dir"), writable.indexOf("resume")), [
		"--add-dir",
		base.cwd,
		"--add-dir",
		"/repo/shared",
	]);
	const readOnly = buildArgv("codex", { ...base, roots, sandboxKey: "read", sandboxMode: "read-only" }).argv;
	assert.equal(readOnly.includes("/repo/shared"), false);
	assert.equal(buildArgv("qoder", { ...base, roots, sandboxKey: "workspace" }).argv.includes("/repo/shared"), true);
	assert.equal(buildArgv("qoder", { ...base, roots, sandboxKey: "read" }).argv.includes("/repo/shared"), false);
});

test("Pi skills 共享根：目录存在才加进 --add-dir，且与其它根同受 sandbox=read 闸门", () => {
	// 测试进程的 AGENT_DIR 指向临时目录（scripts/test.mjs 设 PI_AGENT_DIR），默认没有 skills 子目录。
	const skillsDir = join(AGENT_DIR, "skills");
	assert.equal(existsSync(skillsDir), false, "前置：临时 AGENT_DIR 不该自带 skills");
	assert.equal(buildArgv("qoder", { ...base }).argv.includes(skillsDir), false, "目录不存在就不加");
	assert.equal(buildArgv("codex", { ...base }).argv.includes(skillsDir), false);
	mkdirSync(skillsDir, { recursive: true });
	try {
		assert.equal(buildArgv("qoder", { ...base, roots: ["/repo/shared"] }).argv.includes(skillsDir), true);
		assert.equal(buildArgv("codex", { ...base, roots: ["/repo/shared"] }).argv.includes(skillsDir), true);
		// 反向断言：read 闸门不许为 skills 开后门（两个方言都不加）
		assert.equal(buildArgv("qoder", { ...base, sandboxKey: "read" }).argv.includes(skillsDir), false);
		assert.equal(buildArgv("codex", { ...base, sandboxKey: "read", sandboxMode: "read-only" }).argv.includes(skillsDir), false);
	} finally {
		rmSync(skillsDir, { recursive: true, force: true });
	}
});
