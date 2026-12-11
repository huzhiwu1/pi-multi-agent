import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { test } from "node:test";
import { writeReportServer } from "./report-mcp.js";

/**
 * 端到端验证这个 server：真的 spawn `node report-mcp.mjs`，走一次 MCP 握手 + 一次提交。
 *
 * 为什么必须 spawn 而不是 in-process 调用：被测的正是"独立子进程能否跑起来"这件事
 * （jiti/TS 环境下 import 不了 `.ts`，所以 server 是生成的自包含文件）。in-process 测不出这个。
 */
const validReport = {
	status: "completed",
	summary: "done",
	report: "evidence",
	changedFiles: [],
	tests: "",
	blocker: "",
	nextStep: "",
	firstError: null,
	evidence: [],
	commands: [],
};

async function call(reportDir: string, messages: unknown[]): Promise<{ report?: string; replies: { result?: any; error?: any }[] }> {
	const server = writeReportServer(reportDir);
	const child = spawn(process.execPath, [server], {
		env: { ...process.env, PI_REPORT_DIR: reportDir },
		stdio: ["pipe", "pipe", "inherit"],
	});
	const replies: { result?: any; error?: any }[] = [];
	let buffer = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		let index = buffer.indexOf("\n");
		while (index >= 0) {
			const line = buffer.slice(0, index).trim();
			buffer = buffer.slice(index + 1);
			if (line) replies.push(JSON.parse(line));
			index = buffer.indexOf("\n");
		}
	});
	for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
	// 等最后一条 reply 回来再收尾（避免竞态）
	for (let i = 0; i < 60 && replies.length < messages.filter((m) => (m as { id?: number }).id !== undefined).length; i++)
		await new Promise((r) => setTimeout(r, 50));
	child.stdin.end();
	child.kill("SIGTERM");
	let report: string | undefined;
	try {
		report = readFileSync(join(reportDir, "report.json"), "utf8");
	} catch {
		report = undefined;
	}
	return { report, replies };
}

test("MCP 握手 + tools/list 暴露 submit_report（schema 带 required）", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "report-mcp-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const { replies } = await call(dir, [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
		{ jsonrpc: "2.0", id: 2, method: "tools/list" },
	]);
	assert.equal(replies[0]?.result?.serverInfo?.name, "pi-report");
	const tool = replies[1]?.result?.tools?.[0];
	assert.equal(tool?.name, "submit_report");
	assert.ok(tool?.inputSchema?.required?.includes("status"), "没有 required 就谈不上强制");
});

test("合法报告落盘；非法报告 isError 且不落盘", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "report-mcp-ok-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const ok = await call(dir, [
		{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
		{ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "submit_report", arguments: validReport } },
	]);
	assert.equal(ok.replies[1]?.result?.isError, false);
	assert.equal(JSON.parse(String(ok.report)).summary, "done");

	const badDir = mkdtempSync(join(tmpdir(), "report-mcp-bad-"));
	t.after(() => rmSync(badDir, { recursive: true, force: true }));
	const bad = await call(badDir, [
		{ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_report", arguments: { ...validReport, status: "done" } } },
	]);
	assert.equal(bad.replies[0]?.result?.isError, true);
	assert.match(String(bad.replies[0]?.result?.content?.[0]?.text), /completed/);
	assert.equal(bad.report, undefined, "校验失败不能落盘");
});

/**
 * 挂载规则要窄：默认关、只读任务不挂、用户已挂同名 server 时不覆盖。
 * 这三条都是"挂错了会静默改变别人的行为"，所以必须有断言。
 */
test("挂载规则：显式关时不挂；只读不挂；已有同名不覆盖", async () => {
	const { reportServerMount } = await import("./report-mcp.js");
	const dir = mkdtempSync(join(tmpdir(), "report-mount-"));
	try {
		assert.equal(reportServerMount({ runDir: dir, enabled: false }), undefined, "显式关时不挂");
		assert.ok(
			reportServerMount({ runDir: dir, enabled: true })?.["pi-report"],
			"只读任务也要挂：报告是结论，不是改动清单（早先排除 read 是判断错误）",
		);
		const mine = { "pi-report": { command: "node", args: ["x"], env: {} } };
		assert.equal(reportServerMount({ runDir: dir, enabled: true, mountedMcp: { servers: mine } }), undefined, "不覆盖用户配置");
		const mounted = reportServerMount({ runDir: dir, enabled: true });
		assert.ok(mounted?.["pi-report"], "工作区任务 + 显式开启时应挂上");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/**
 * 默认开：用户不该为了"报告能用"去设环境变量（用户明确要求）。
 * 环境变量只在显式设置时作为排障覆盖。
 */
test("reportTool 默认开（不配就是开）；env=0 可临时关", async () => {
	const { reportServerMount } = await import("./report-mcp.js");
	const dir = mkdtempSync(join(tmpdir(), "report-default-"));
	const before = process.env.PI_REPORT_MCP;
	try {
		delete process.env.PI_REPORT_MCP;
		assert.ok(reportServerMount({ runDir: dir })?.["pi-report"], "默认必须挂上");
		process.env.PI_REPORT_MCP = "0";
		assert.equal(reportServerMount({ runDir: dir }), undefined, "排障时能立刻关");
	} finally {
		if (before === undefined) delete process.env.PI_REPORT_MCP;
		else process.env.PI_REPORT_MCP = before;
		rmSync(dir, { recursive: true, force: true });
	}
});

test("agent 侧 pi_message 真的能发消息（写进 messages/ 队列）", async (t) => {
	const { renderReportServerSource } = await import("./report-mcp.js");
	const dir = mkdtempSync(join(tmpdir(), "mcp-msg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const entry = join(dir, "server.mjs");
	writeFileSync(entry, renderReportServerSource());

	const child = spawn(process.execPath, [entry], { env: { ...process.env, PI_REPORT_DIR: dir }, stdio: ["pipe", "pipe", "inherit"] });
	t.after(() => child.kill());
	let buffer = "";
	const replies: { id?: number; result?: { isError?: boolean; content?: { text: string }[] } }[] = [];
	child.stdout!.on("data", (chunk: Buffer) => {
		buffer += chunk.toString();
		for (const line of buffer.split("\n")) {
			if (!line.trim()) continue;
			try {
				replies.push(JSON.parse(line));
			} catch {
				/* 半行 */
			}
		}
		buffer = "";
	});
	const send = (msg: unknown) => child.stdin!.write(`${JSON.stringify(msg)}\n`);
	send({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
	send({
		jsonrpc: "2.0",
		id: 2,
		method: "tools/call",
		params: { name: "pi_message", arguments: { to: "lead", type: "question", body: "接口返回什么？" } },
	});
	await new Promise((r) => setTimeout(r, 1200));
	const reply = replies.find((r) => r.id === 2);
	assert.ok(reply, `没收到 pi_message 的回复：${JSON.stringify(replies)}`);
	assert.equal(reply.result?.isError, false);
	const files = readdirSync(join(dir, "messages")).filter((f) => f.endsWith(".json"));
	assert.equal(files.length, 1, "消息必须落盘");
	const msg = JSON.parse(readFileSync(join(dir, "messages", files[0]), "utf8"));
	assert.equal(msg.body, "接口返回什么？");
	assert.equal(msg.type, "question");
});
