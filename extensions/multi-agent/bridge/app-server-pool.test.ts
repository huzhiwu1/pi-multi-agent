import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { appServerConnectionKey, createAppServerPool } from "./app-server-pool.js";
import { AppServerExitError, runAppServerTurn, startAppServer } from "./app-server.js";

function fixture(context: TestContext, idleMs?: number) {
	const cwd = mkdtempSync(join(tmpdir(), "pma-app-server-pool-"));
	const bin = join(cwd, "codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
const readline = require("node:readline");
let turnCount = 0;
const write = (message) => console.log(JSON.stringify(message));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const { id, method } = JSON.parse(line);
	const reply = (result) => write({ id, result });
	switch (method) {
		case "initialize": reply({}); break;
		case "thread/start": reply({ thread: { id: "thread" + (turnCount + 1) } }); break;
		case "turn/start": {
			const count = ++turnCount;
			reply({ turn: { id: "turn" + count } });
			write({ method: "turn/completed", params: {
				threadId: "thread" + count, turn: { id: "turn" + count, status: "completed" },
			} });
			break;
		}
		case "fixture/exit": process.exit(7);
	}
});
`,
		{ mode: 0o700 },
	);
	const pool = createAppServerPool(idleMs);
	const launch = { bin, cwd };
	const key = appServerConnectionKey(launch);
	const start = context.mock.fn(async () => {
		const connection = await startAppServer(launch);
		context.after(() => connection.close());
		return connection;
	});
	context.after(() => {
		pool.closeAll();
		rmSync(cwd, { recursive: true, force: true });
	});
	return { cwd, key, pool, start };
}

test("app-server pool reuses one process for two independent turns", async (context) => {
	const { cwd, key, pool, start } = fixture(context);
	const first = await pool.getConnection(key, start);
	const next = pool.getConnection(key, start);
	for (const ordinal of [1, 2]) {
		const connection = ordinal === 1 ? first : await next;
		const events = [];
		for await (const event of runAppServerTurn(connection, { cwd, prompt: "Reply OK", sandbox: "read" })) events.push(event);
		assert.deepEqual(events[0], { kind: "session.started", id: `thread${ordinal}` });
		assert.equal(events.at(-1)?.kind, "turn.finished");
		pool.releaseAfterTurn(key, connection, { keepForResume: true });
	}
	assert.equal(start.mock.callCount(), 1);
});

test("app-server pool closes an idle connection after the configured timeout", async (context) => {
	const { key, pool, start } = fixture(context, 15);
	const connection = await pool.getConnection(key, start);
	pool.releaseAfterTurn(key, connection, { keepForResume: true });
	await connection.closed;
	assert.deepEqual(pool.stats(), { total: 0, active: 0, idle: 0 });
});

test("app-server pool relaunches after a server process exits", async (context) => {
	const { key, pool, start } = fixture(context);
	const connection = await pool.getConnection(key, start);
	await assert.rejects(connection.request("fixture/exit", {}), AppServerExitError);
	assert.notEqual(await pool.getConnection(key, start), connection);
	assert.equal(start.mock.callCount(), 2);
});

test("app-server pool can relaunch after closeAll and keeps distinct keys separate", async (context) => {
	const { cwd, key, pool, start } = fixture(context);
	const connection = await pool.getConnection(key, start);
	const otherKey = appServerConnectionKey({ cwd, bin: "another-codex" });
	const other = await pool.getConnection(otherKey, start);
	assert.notEqual(other, connection);
	pool.releaseAfterTurn(key, connection, { keepForResume: true });
	pool.releaseAfterTurn(otherKey, other, { keepForResume: true });
	pool.closeAll();
	await Promise.all([connection.closed, other.closed]);
	assert.notEqual(await pool.getConnection(key, start), connection);
});

test("app-server pool cancels the idle timer during a borrowed turn", async (context) => {
	const { cwd, key, pool, start } = fixture(context, 15);
	const connection = await pool.getConnection(key, start);
	pool.releaseAfterTurn(key, connection, { keepForResume: true });
	assert.equal(await pool.getConnection(key, start), connection);
	const turn = runAppServerTurn(connection, { cwd, prompt: "Reply OK", sandbox: "read" });
	assert.equal((await turn.next()).value?.kind, "session.started");
	await delay(40);
	assert.equal(connection.isClosed, false);
	pool.closeAll();
	assert.equal(connection.isClosed, false);
	for await (const event of turn) {
		if (event.kind === "turn.finished") assert.equal(event.status, "done");
	}
	pool.releaseAfterTurn(key, connection, { keepForResume: true });
	await connection.closed;
});

test("reapStale 只回收主人已退出的池进程，不碰别的 Pi", async (context) => {
	const { cwd, pool } = fixture(context);
	const { spawn } = await import("node:child_process");
	const { processStart } = await import("../core/sys.js");
	const { AGENT_DIR } = await import("../core/config.js");
	const registryPath = join(AGENT_DIR, "app-server-pool.json");
	// 两个"别人的"子进程：一个主人已死、一个主人还活着
	const dead = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
	const live = spawn(process.execPath, ["-e", "setTimeout(()=>{}, 60000)"], { stdio: "ignore" });
	context.after(() => {
		dead.kill("SIGKILL");
		live.kill("SIGKILL");
		rmSync(cwd, { recursive: true, force: true });
	});
	await delay(100);
	const rows = [
		{ key: "k-dead", pid: dead.pid!, processStart: processStart(dead.pid!) ?? "", owner: { pid: 999999, processStart: "gone" }, at: 1 },
		{
			key: "k-live",
			pid: live.pid!,
			processStart: processStart(live.pid!) ?? "",
			owner: { pid: process.pid, processStart: processStart(process.pid) ?? "" },
			at: 1,
		},
	];
	writeFileSync(registryPath, JSON.stringify(rows));
	const reaped = pool.reapStale();
	assert.equal(reaped, 1);
	await delay(200); // SIGKILL 是异步的：等内核回收后再判断存活
	assert.equal(identityAliveOf(rows[1].pid), true, "别的 Pi 的进程必须还活着");
	assert.equal(identityAliveOf(rows[0].pid), false, "主人已退出的进程应被回收");
	const left = JSON.parse(readFileSync(registryPath, "utf8")) as { key: string }[];
	// 只断言"该清的被清、该留的被留"：registry 路径是共享的 AGENT_DIR，同一套件里别的测试
	// 也会往里写行（实测并发下 deepEqual 会多出一条别人写的 key）。比整个列表等于在测别人的状态。
	const keys = left.map((row) => row.key);
	assert.ok(!keys.includes("k-dead"), "主人已退出的行必须被清掉");
	assert.ok(keys.includes("k-live"), "别的 Pi 的行必须原样留下");
});

function identityAliveOf(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/**
 * 独占借用是**设计**，不是意外（2026-12-14 用户实测："两个一样的 agent，第二个一直无输出"）。
 *
 * 一个 app-server 连接同时只能有一个活跃 turn：通知与 interrupt 都是 per-turn 订阅，
 * 第二个借用者会顶掉前一个的 subscription。所以同 profile/cwd 的第二个 run 会**排队**。
 * 这条用例把这个语义钉住：谁把独占改成共享，必须显式改这里并解释通知串台怎么办。
 */
test("同键的连接独占借用：第二个 acquire 必须等第一个释放才开始", async (context) => {
	const { pool, key, start } = fixture(context);
	const first = await pool.acquireConnection(key, start);
	let secondStarted = false;
	const secondBorrow = pool.acquireConnection(key, async () => {
		secondStarted = true;
		return first.connection;
	});
	await delay(50);
	assert.equal(secondStarted, false, "第一个借用未释放时，第二个不许被启动（否则通知会串台）");
	pool.releaseAfterTurn(key, first.connection, { keepForResume: true });
	const second = await secondBorrow;
	// 释放后连接是热的：第二个借用直接复用，**不会**再 start（这正是池存在的理由）。
	assert.equal(secondStarted, false, "排队结束后应命中暖连接，而不是重新拉起进程");
	assert.equal(second.connection, first.connection, "排队结束后复用同一连接");
	pool.releaseAfterTurn(key, second.connection, { keepForResume: true });
});
