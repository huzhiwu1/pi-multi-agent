import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { buildArgv } from "./argv.js";
import { validateArgv } from "./argv-guard.js";
import { parseHelp, type AgentCapabilities } from "./capabilities.js";

const qoderCapabilities: AgentCapabilities = {
	supported: true,
	version: "1.0.0",
	resolvedBin: "/qoderclicn",
	root: parseHelp(readFileSync("test/fixtures/help/qoder.txt", "utf8")),
	subcommands: {},
};

test("argv guard reports the first non-string token even when capability probing failed", () => {
	const expected = { ok: false, errors: ["argv 含非字符串元素：index=1"] };
	assert.deepEqual(validateArgv(["-p", null], qoderCapabilities, "qoder"), expected);
	assert.deepEqual(validateArgv(["-p", undefined], { supported: false, reason: "missing help" }, "qoder"), expected);
});

test("argv guard accepts generated Qoder resume arguments with a prompt", () => {
	for (const flag of ["-p", "-o", "--permission-mode", "-w", "-r", "-m", "--reasoning-effort", "--add-dir"]) {
		assert.ok(Object.hasOwn(qoderCapabilities.root.flags, flag), flag);
	}
	const { argv } = buildArgv("qoder", {
		cwd: "/repo",
		sandboxKey: "read",
		sandboxMode: "read-only",
		model: "qoder-model",
		effort: "high",
		resumeThread: "thread-id",
		runDir: "/run",
		prompt: "Inspect the working tree",
		worktree: false,
	});
	assert.deepEqual(validateArgv(argv, qoderCapabilities, "qoder"), { ok: true });
});

test("real Codex help accepts plan-only fork argv and reports resume flags in their own scope", () => {
	const help = readFileSync("test/fixtures/help/codex.txt", "utf8");
	const scopes = help.split(/(?=^Usage: codex\b)/m);
	const scope = (usage: string) => {
		const section = scopes.find((candidate) => candidate.startsWith(`Usage: ${usage} [OPTIONS]`));
		assert.ok(section, usage);
		return parseHelp(section);
	};
	const root = scope("codex");
	const exec = scope("codex exec");
	const resume = scope("codex exec resume");
	const fork = scope("codex exec fork");
	assert.ok(root.commands.includes("exec"));
	assert.ok(exec.commands.includes("fork"));
	for (const flag of ["-C", "-s", "--add-dir", "-m", "-c", "--json", "--output-schema", "-o"]) {
		assert.ok(Object.hasOwn(exec.flags, flag), flag);
	}
	for (const subcommand of [resume, fork]) {
		for (const flag of ["-m", "-c", "--json", "--output-schema", "-o"]) assert.ok(Object.hasOwn(subcommand.flags, flag), flag);
	}
	const capabilities: AgentCapabilities = {
		supported: true,
		resolvedBin: "/codex",
		version: "fixture",
		root,
		exec,
		subcommands: { resume, fork },
	};
	const { argv } = buildArgv("codex", {
		cwd: "/repo",
		sandboxKey: "read",
		sandboxMode: "read-only",
		planOnly: true,
		resumeThread: "thread-id",
		runDir: "/run",
		prompt: "Produce a plan",
		worktree: false,
		model: "codex-model",
		effort: "high",
		outputSchema: "/run/schema.json",
	});
	assert.ok(argv.includes("fork"));
	assert.deepEqual(validateArgv(argv, capabilities, "codex"), { ok: true });
});
