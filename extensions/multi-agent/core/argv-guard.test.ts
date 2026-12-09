import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentCapabilities } from "./capabilities.js";
import { validateArgv, validateSpawnArgv } from "./argv-guard.js";

const codexCapabilities: AgentCapabilities = {
	supported: true,
	version: "codex 1.0.0",
	resolvedBin: "/codex",
	root: { flags: {}, commands: ["exec"] },
	exec: { flags: { "-C": 1, "-s": 1, "--add-dir": 1 }, commands: ["resume"] },
	subcommands: { resume: { flags: { "-m": 1, "-c": 1, "--json": 0, "--skip-git-repo-check": 0 }, commands: [] } },
};

test("rejects an unknown flag and missing positional argument", () => {
	const result = validateArgv(["exec", "resume", "thread-id", "--unknown"], codexCapabilities, "codex");
	assert.equal(result.ok, false);
	if (!result.ok)
		assert.deepEqual(result.errors, ["--unknown 未出现在 resume 的 --help 中", "resume 需要会话 ID 和 prompt（stdin 用 -）"]);
});

test("sandbox must precede resume, while model and config can follow it", () => {
	const invalid = validateArgv(["exec", "resume", "thread-id", "-s", "read-only", "-"], codexCapabilities, "codex");
	assert.equal(invalid.ok, false);
	if (!invalid.ok) assert.ok(invalid.errors.includes("-s 必须放在 resume 之前"));
	assert.deepEqual(
		validateArgv(
			["exec", "-s", "read-only", "resume", "thread-id", "-m", "model", "-c", "key=value", "--json", "--skip-git-repo-check", "-"],
			codexCapabilities,
			"codex",
		),
		{ ok: true },
	);
});

test("skips unknown capabilities only when the task can proceed without them", async () => {
	const unknown = { supported: false, reason: "--help timed out" } as const;
	assert.deepEqual(validateArgv([], unknown, "codex"), { ok: true, skipped: true, reason: "--help timed out" });
	assert.equal(validateArgv([], unknown, "codex", ["--explicit"]).ok, false);
	assert.equal((await validateSpawnArgv([], "codex", undefined, { transport: "app-server" })).ok, false);
	assert.equal((await validateSpawnArgv([], "codex", undefined, { skills: ["formatter"] })).ok, false);
	assert.equal((await validateSpawnArgv([], "codex", undefined, { mcp: ["docs"] })).ok, false);
});
