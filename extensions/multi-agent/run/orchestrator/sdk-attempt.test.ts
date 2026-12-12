import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { SpawnArgs } from "../../core/types.js";
import { buildReceipt } from "../../store/receipt.js";
import { skipResult } from "../report.js";
import { runSelectedAttempt } from "./sdk-attempt.js";

function fixture(testContext: TestContext): SpawnArgs {
	const cwd = mkdtempSync(join(tmpdir(), "sdk-attempt-"));
	testContext.after(() => rmSync(cwd, { force: true, recursive: true }));
	return {
		agent: "codex",
		argv: ["app-server"],
		cwd,
		runDir: join(cwd, "run-id"),
		label: "protocol-test",
		sandboxLabel: "workspace-write",
		prompt: "Return a report",
		promptViaStdin: true,
		timeoutMs: 5000,
	};
}

test("默认 Codex 预检失败直接返回错误，不调用其他传输", async (testContext) => {
	const spawn = fixture(testContext);
	const result = await runSelectedAttempt(
		spawn,
		{ spec: { task: "Return a report" } },
		{ appServer: { bin: join(spawn.cwd, "missing-codex"), cwd: spawn.cwd, env: { CODEX_HOME: spawn.cwd } } },
	);
	assert.equal(result.status, "skipped");
	assert.equal(result.transport, undefined);
	assert.match(result.error ?? "", /Codex CLI 不存在或不可执行/);
	assert.match(result.error ?? "", /\/agent bin codex/);
});

test("不支持的 CLI 专属要求在启动会话前失败", async (testContext) => {
	const spawn = fixture(testContext);
	const bin = join(spawn.cwd, "codex");
	writeFileSync(bin, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
	writeFileSync(join(spawn.cwd, "auth.json"), "{}");
	const result = await runSelectedAttempt(
		spawn,
		{ spec: { task: "Return a report", transport: "app-server", requiredFlags: ["--cli-flag"] } },
		{ appServer: { bin, cwd: spawn.cwd, env: { CODEX_HOME: spawn.cwd } } },
	);
	assert.equal(result.status, "skipped");
	assert.match(result.error ?? "", /app-server 不支持派发要求 --cli-flag/);
	assert.match(result.error ?? "", /移除这些 CLI 专属要求/);
});

test("receipt preserves optional control and permission audit fields", (testContext) => {
	const spawn = fixture(testContext);
	const result = { ...skipResult(spawn.label, "fixture"), runDir: spawn.runDir };
	result.controlLevel = "L2";
	result.nativeInventory = "unknown";
	result.permissionExceptions = [".env.local"];
	const receipt = buildReceipt(result.id, result);
	assert.equal(receipt?.controlLevel, "L2");
	assert.equal(receipt?.nativeInventory, "unknown");
	assert.deepEqual(receipt?.permissionExceptions, [".env.local"]);
});
