import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { APP_SERVER_FIXTURE_PRELUDE } from "../../../test/helpers/app-server-fixture.js";

const agentDirectory = mkdtempSync(join(tmpdir(), "tools-integrity-agent-"));
process.env.PI_AGENT_DIR = agentDirectory;
process.env.PI_CODEX_RUNS_DIR = join(agentDirectory, "runs");
process.env.PI_CODEX_WORKTREE_DIR = join(agentDirectory, "worktrees");
// 前台通道 2026-12-10 起只对自动化测试开放（生产一律后台，见 ISSUES 同日条目）：
// 这些用例验证的是"报告正文如何穿过渲染层"，与派发模式无关，所以显式打开测试通道。
process.env.PI_ALLOW_FOREGROUND = "1";
after(() => rmSync(agentDirectory, { recursive: true, force: true }));
const { createExtensionState } = await import("../app/state.js");
const { readReportArtifact } = await import("../store/runs.js");
const { renderReports } = await import("./report.js");
const { readReceipt } = await import("../store/receipt.js");

async function delegateFixture(context: TestContext, body: string, commandCount = 0) {
	const cwd = mkdtempSync(join(tmpdir(), "delegate-integrity-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	// 验收恒开：cwd 必须是真 git 仓库，否则 captureWorkspace 按 diff-unavailable 判失败。
	for (const args of [
		["init", "-q"],
		["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-qm", "base"],
	]) {
		const result = spawnSync("git", args, { cwd, encoding: "utf8" });
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	}
	for (const environmentName of ["PI_CODEX_QUESTIONS", "PI_CODEX_SCHEDULER", "PI_CODEX_BRIDGE_EVENTS", "PI_CODEX_RETRY"]) {
		const previous = process.env[environmentName];
		process.env[environmentName] = "0";
		context.after(() => {
			if (previous === undefined) delete process.env[environmentName];
			else process.env[environmentName] = previous;
		});
	}
	// Pi 的 TypeBox 只存在于 Pi 的安装布局里：mac 是 ~/Library/pnpm/global/5/.pnpm，linux 是另一套。
	// 以前写死 mac 路径，公司机（Linux）上 readdirSync 直接 ENOENT。
	const packages = [
		join(homedir(), "Library/pnpm/global/5/.pnpm"),
		join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "pnpm/global/10/.pnpm"),
		join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "pnpm/global/5/.pnpm"),
	].find((root) => existsSync(root));
	if (!packages) return undefined;
	const typeboxPackage = readdirSync(packages)
		.filter((name) => name.startsWith("typebox@"))
		.sort()
		.at(-1);
	if (!typeboxPackage) return undefined;
	const modules = join(dirname(dirname(dirname(fileURLToPath(import.meta.url)))), "node_modules");
	mkdirSync(modules, { recursive: true });
	const typeboxLink = join(modules, "typebox");
	if (!existsSync(typeboxLink)) {
		symlinkSync(join(packages, typeboxPackage, "node_modules/typebox"), typeboxLink);
		context.after(() => rmSync(typeboxLink, { force: true }));
	}
	const bin = join(cwd, "fake-codex");
	const report = {
		status: "completed",
		summary: "已保存权威报告",
		report: body,
		changedFiles: [],
		tests: "local verification",
		blocker: "",
		firstError: null,
		evidence: [],
		commands: [],
		nextStep: "",
	};
	writeFileSync(
		bin,
		`#!${process.execPath}
${APP_SERVER_FIXTURE_PRELUDE}
const fs = require('node:fs');
process.stdin.resume();
process.stdin.on('end', () => {
 const args = process.argv.slice(2);
 const report = ${JSON.stringify(report)};
 fs.writeFileSync(args[args.indexOf('-o') + 1], JSON.stringify(report));
 console.log(JSON.stringify({type: 'thread.started', thread_id: '22222222-2222-4222-8222-222222222222'}));
 for (let commandIndex = 0; commandIndex < ${commandCount}; commandIndex++) {
  console.log(JSON.stringify({type: 'item.completed', item: {type: 'command_execution', command: 'command-' + commandIndex + ' ' + 'argument '.repeat(100), exit_code: 0}}));
 }
 console.log(JSON.stringify({type: 'item.completed', item: {type: 'agent_message', text: JSON.stringify(report)}}));
 console.log(JSON.stringify({type: 'turn.completed', usage: {input_tokens: 1, output_tokens: 1}}));
});
}
`,
	);
	chmodSync(bin, 0o755);
	const state = createExtensionState();
	context.after(() => state.appServerPool?.closeAll());
	let delegate: any;
	const pi = {
		registerTool: (entry: any) => {
			if (entry.name === "delegate") delegate = entry;
		},
	} as unknown as ExtensionAPI;
	const { registerTools } = await import("./tools.js");
	registerTools(pi, state);
	const extensionContext = {
		cwd,
		isIdle: () => true,
		ui: { notify() {}, setStatus() {}, setWidget() {} },
	} as unknown as ExtensionContext;
	const execute = (maxOutputChars = 1) =>
		delegate.execute(
			"integrity-call",
			{
				task: "implement report integrity using local evidence",
				force: true,
				name: "integrity",
				sandbox: "read",
				binPath: bin,
				transport: "app-server",
				maxOutputChars,
				// 前台通道 2026-12-10 起只对自动化测试开放（生产一律后台，见 ISSUES 同日条目）
				detach: false,
			},
			undefined,
			undefined,
			extensionContext,
		);
	return { execute, state };
}

test("delegate preserves a Chinese evidence report through tiny inner and outer soft budgets", async (context) => {
	const body = `${"结论".repeat(1100)}\n|中段证据|反例|\n|---|---|\n|sentinel|retained|\n${"风险".repeat(1200)}`;
	const fixture = await delegateFixture(context, body, 100);
	if (!fixture) return context.skip("本机找不到 Pi 的 typebox（pnpm/npm 全局都没有）");
	const returned = await fixture.execute();
	const text = returned.content[0].text;
	assert.ok(text.includes(body));
	assert.equal(text.split(body).length, 2);
	const detail = returned.details.results[0];
	assert.equal(detail.status, "completed");
	assert.equal(
		detail.integrity.complete,
		true,
		JSON.stringify({
			status: detail.status,
			exitCode: detail.exitCode,
			reportRef: detail.reportRef,
			structuredStatus: detail.structured?.status,
			integrity: detail.integrity,
		}),
	);
	assert.equal(detail.integrity.partial, false);
	assert.ok(!detail.integrity.truncatedFields.includes("presentation.report"));
	assert.ok(detail.integrity.truncatedFields.includes("presentation.commands"));
	const commands = detail.integrity.artifacts.find((artifact: any) => artifact.kind === "commands");
	assert.equal(JSON.parse(readFileSync(commands.path, "utf8")).length, 100);
	assert.ok(text.includes(commands.path));
	assert.equal(fixture.state.delegations, 1);
});

test("delegate artifact mode propagates the exact renderer envelope and a readable canonical report", async (context) => {
	const body = "超长正文证据😀".repeat(6000);
	const fixture = await delegateFixture(context, body);
	if (!fixture) return context.skip("本机找不到 Pi 的 typebox（pnpm/npm 全局都没有）");
	const returned = await fixture.execute(40);
	const detail = returned.details.results[0];
	// meta.json 已退役（C2）：渲染要的字段全部来自回执（退出码/终态）与已落盘产物，
	// 不再从 run 目录的派生元信息拼装。
	const receipt = readReceipt(detail.runDir);
	const restored = {
		...detail,
		runDir: detail.runDir,
		status: receipt!.sourceStatus,
		exitCode: receipt!.exitCode ?? 0,
		lastMessage: "",
		commands: [],
	};
	assert.equal(readReportArtifact(restored), body);
	const rendered = renderReports([restored], { maxOutputChars: 40 });
	assert.deepEqual(detail.integrity, rendered.envelopes[0]);
	assert.ok(
		detail.integrity.truncatedFields.includes("presentation.report"),
		JSON.stringify({
			reportChars: detail.integrity.reportChars,
			structuredChars: detail.structured?.report?.length,
			fields: detail.integrity.truncatedFields,
			prefix: returned.content[0].text.slice(0, 600),
		}),
	);
	assert.ok(returned.content[0].text.includes(detail.integrity.artifacts.find((artifact: any) => artifact.kind === "report").path));
	assert.ok(!returned.content[0].text.includes(body));
	assert.ok(!returned.content[0].text.includes("[truncated"));
	assert.ok(!returned.content[0].text.includes("codex-runs/<run>"));
});
