import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const directory = mkdtempSync(join(tmpdir(), "provider-setup-"));
test.after(() => rmSync(directory, { recursive: true, force: true }));
process.env.PI_AGENT_DIR = directory;
process.env.CODEX_HOME = directory;
const executable = join(directory, "codex");
writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
process.env.PI_CODEX_BIN = executable;
const configPath = join(directory, "agents.json");

const { registerSetupCommand } = await import("./setup.js");
const { runSelectedAttempt } = await import("../run/orchestrator/sdk-attempt.js");
const { buildReceipt } = await import("../store/receipt.js");
const { skipResult } = await import("../run/report.js");
const { renderDelegateReceipts } = await import("./receipt-view.js");

async function invoke(args: string): Promise<string> {
	let output = "";
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	registerSetupCommand({
		registerCommand(name, options) {
			assert.equal(name, "agent-setup");
			command = options;
		},
	} as Pick<ExtensionAPI, "registerCommand"> as ExtensionAPI);
	await command!.handler(args, {
		ui: {
			notify(message: string) {
				output = message;
			},
		},
	} as never);
	return output;
}

test("agent-setup --check on an unauthenticated provider only reports and does not create agents.json", async () => {
	assert.match(await invoke("codex --check"), /codex \| 是 \| 未就绪/);
	assert.equal(existsSync(configPath), false);
	assert.match(await invoke("codex"), /codex login/);
	assert.equal(existsSync(configPath), false);
});

test("agent-setup --exec-fallback saves loginSkipped and exec and carries the marker into the brief receipt", async () => {
	assert.match(await invoke("codex --exec-fallback"), /能力受限：未登录/);
	const { profiles } = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(profiles.codex.loginSkipped, true);
	assert.equal(profiles.codex.transport, "exec");
	assert.match(await invoke("--check"), /能力受限：未登录/);
	const result = await runSelectedAttempt(
		{
			agent: "codex",
			argv: ["exec"],
			cwd: directory,
			runDir: directory,
			label: "fixture",
			prompt: "",
			timeoutMs: 1000,
			sandboxLabel: "read-only",
			promptViaStdin: true,
		},
		{ spec: { task: "fixture" } },
		async () => skipResult("fixture", "fake exec"),
		{
			transport: profiles.codex.transport,
			loginSkipped: profiles.codex.loginSkipped,
			env: {},
			loadCodex: async () => assert.fail("SDK loaded"),
		},
	);
	assert.equal(result.loginSkipped, true);
	assert.equal(result.transport, "exec");
	assert.equal(buildReceipt(result.id, result)?.loginSkipped, true);
	assert.match(renderDelegateReceipts([result]).text, /⚠ 未登录，能力受限（\/agent-setup 可修复）/);
});
