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

const { createCommandRouter } = await import("./command-router.js");
const { registerSetupCommand } = await import("./setup.js");
const { runSelectedAttempt } = await import("../run/orchestrator/sdk-attempt.js");
const { buildReceipt } = await import("../store/receipt.js");
const { skipResult } = await import("../run/report.js");
const { renderDelegateReceipts } = await import("./receipt-view.js");

async function invoke(
	args: string,
	extra: { hasUI?: boolean; input?: () => string | undefined; select?: () => string | undefined } = {},
): Promise<string> {
	let output = "";
	let command: Parameters<ExtensionAPI["registerCommand"]>[1] | undefined;
	const router = createCommandRouter();
	registerSetupCommand(router.agent);
	const unexpectedDispatch = async () => assert.fail("setup should not dispatch tasks");
	router.register(
		{
			registerCommand(name, options) {
				if (name === "agent") command = options;
			},
		},
		unexpectedDispatch,
		unexpectedDispatch,
	);
	assert.ok(command);
	await command.handler(`setup ${args}`, {
		hasUI: extra.hasUI ?? false,
		ui: {
			notify(message: string) {
				output = message;
			},
			input: async () => extra.input?.(),
			select: async () => extra.select?.(),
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
	assert.match(renderDelegateReceipts([result]).text, /⚠ 未登录，能力受限（\/agent setup 可修复）/);
});

test("agent-setup --pat 把 PAT 持久写进 profile.env，回显只给掩码", async () => {
	const token = "pt-abcdefghijklmnopqrstuvwxyz";
	const output = await invoke(`qoder-cn --pat ${token}`);
	assert.match(output, /已把 PAT（pt-ab…wxyz）持久写入 qoder-cn\.env/);
	assert.doesNotMatch(output, /efghijklmn/);
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(saved.profiles["qoder-cn"].env.QODERCN_PERSONAL_ACCESS_TOKEN, token);
	assert.equal(saved.defaults.qoder, "qoder-cn");
	// 落盘后必须能被状态表看见：profile.env 优先于进程环境，否则用户存了盘仍被判未就绪。
	assert.match(await invoke("qoder-cn --check"), /qoder-cn \| .*\| 是 \| PAT/);
});

test("未登录时 /agent-setup qoder-cn 弹框粘贴 PAT，落盘且只回显掩码", async () => {
	// 复用上一个用例落盘的 agents.json，先摘掉 env 造出"未登录"状态
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	delete saved.profiles["qoder-cn"].env;
	// configDir 指向空的临时目录：否则会被本机 ~/.qoder-cn 的本地登录态判成"已登录"，走不到弹框
	saved.profiles["qoder-cn"].configDir = join(directory, "qoder-cfg");
	writeFileSync(configPath, JSON.stringify(saved));
	const token = "pt-zzzzzzzzzzzzzzzzzzzzzzzz";
	const output = await invoke("qoder-cn", { hasUI: true, input: () => token });
	assert.match(output, /已把 PAT（pt-zz…zzzz）持久写入 qoder-cn\.env/);
	assert.doesNotMatch(output, /zzzzzzzzzz/);
	assert.equal(JSON.parse(readFileSync(configPath, "utf8")).profiles["qoder-cn"].env.QODERCN_PERSONAL_ACCESS_TOKEN, token);
	// 取消（输入框返回空）时不得写盘
	const cleared = JSON.parse(readFileSync(configPath, "utf8"));
	delete cleared.profiles["qoder-cn"].env;
	writeFileSync(configPath, JSON.stringify(cleared));
	const cancelled = await invoke("qoder-cn", { hasUI: true, input: () => undefined });
	assert.match(cancelled, /qoder\.cn\/account\/integrations/);
	assert.equal(JSON.parse(readFileSync(configPath, "utf8")).profiles["qoder-cn"].env, undefined);
});

test("--profile 指定第二个账户：只写它，且不动默认账户", async () => {
	const saved = JSON.parse(readFileSync(configPath, "utf8"));
	saved.profiles["qoder-b"] = { agent: "qoder", configDir: join(directory, "qoder-b-cfg"), label: "备账户" };
	writeFileSync(configPath, JSON.stringify(saved));
	const token = "pt-bbbbbbbbbbbbbbbbbbbbbbbb";
	const output = await invoke("qoder-cn --profile qoder-b", { hasUI: true, input: () => token });
	assert.match(output, /已把 PAT（pt-bb…bbbb）持久写入 qoder-b\.env/);
	const after = JSON.parse(readFileSync(configPath, "utf8"));
	assert.equal(after.profiles["qoder-b"].env.QODERCN_PERSONAL_ACCESS_TOKEN, token);
	// 默认账户仍是 qoder-cn：加账户不该悄悄改派发对象
	assert.equal(after.defaults.qoder, "qoder-cn");
	assert.equal(after.profiles["qoder-cn"].env, undefined);
});

test("--profile 拼错账户名时拒绝写入，不留半配状态", async () => {
	const output = await invoke("qoder-cn --profile qoder-tpyo", { hasUI: true, input: () => "pt-cccccccccccccccccccccccc" });
	assert.match(output, /没有 qoder 账户 "qoder-tpyo"/);
	assert.equal(JSON.parse(readFileSync(configPath, "utf8")).profiles["qoder-tpyo"], undefined);
});
