import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { appServerConnectionKey, createAppServerPool } from "./app-server-pool.js";
import { AppServerExitError, runAppServerTurn, startAppServer } from "./app-server.js";

function fixture(context: TestContext, idleMs?: number) {
	const cwd = mkdtempSync(join(tmpdir(), "pma-app-server-pool-"));
	const bin = join(cwd, "codex");
	writeFileSync(bin, `#!${process.execPath}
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
`, { mode: 0o700 });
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
