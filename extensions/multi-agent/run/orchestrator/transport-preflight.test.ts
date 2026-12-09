import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { SpawnArgs } from "../../core/types.js";
import type { CodexLike } from "../../bridge/sdk-codex.js";
import { skipResult } from "../../ui/report.js";
import { runSelectedAttempt } from "./sdk-attempt.js";

// runDir 必须落在临时目录：之前写成 "." 会把 validation.json 与 report-attempt-0.md
// 直接写进仓库根，测试跑完看起来像"未提交的产物"，实际是测试污染。
const spawn: SpawnArgs = {
	agent: "codex",
	argv: ["exec", "--non-sdk-flag"],
	cwd: ".",
	runDir: mkdtempSync(join(tmpdir(), "pma-preflight-")),
	label: "test dispatch",
	prompt: "Return report",
	promptViaStdin: true,
	timeoutMs: 1000,
	sandboxLabel: "read-only",
};

test("explicit exec is selected even when SDK is enabled", async () => {
	const expected = skipResult(spawn.label, "exec callback called");
	const result = await runSelectedAttempt(
		spawn,
		{ spec: { task: "Return report", transport: "exec", requiredFlags: ["--cli-flag"] } },
		async () => expected,
		{ env: { PI_MULTI_AGENT_SDK: "1" }, loadCodex: async () => assert.fail("SDK loaded") },
	);
	assert.equal(result, expected);
});

test("SDK rejects unmapped explicit CLI flags in the selected SDK scope", async () => {
	const loadCodex = async (): Promise<CodexLike> => ({
		startThread: () => assert.fail("SDK started"),
		resumeThread: () => assert.fail("SDK resumed"),
	});
	const result = await runSelectedAttempt(
		spawn,
		{ spec: { task: "Return report", requiredFlags: ["--cli-flag"] } },
		async () => assert.fail("exec launched"),
		{ env: { PI_MULTI_AGENT_SDK: "1" }, loadCodex },
	);
	assert.equal(result.status, "skipped");
	assert.match(result.error ?? "", /sdk-codex .*--cli-flag/);
});

test.after(() => rmSync(spawn.runDir, { recursive: true, force: true }));
