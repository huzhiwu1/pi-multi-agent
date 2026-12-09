/**
 * Uses a local JSONL child to verify the bridge-to-lease contract without
 * credentials or a Codex binary. The child is real and lease start identities are deterministic because
 * the system start-time probe can be unavailable in sandboxed tests.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startAppServer } from "./app-server.js";
import { createSharedLeases, processAlive } from "../run/leases.js";

const testProcessStart = (pid: number) => `test-start-${pid}`;

function fixture(context: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "pma-app-server-lease-"));
	context.after(() => rmSync(cwd, { recursive: true, force: true }));
	const bin = join(cwd, "codex");
	writeFileSync(
		bin,
		`#!${process.execPath}
require("node:readline").createInterface({input: process.stdin}).on("line", (line) => {
	const request = JSON.parse(line);
	if (request.id) console.log(JSON.stringify({id: request.id, result: process.pid}));
});
setInterval(() => {}, 1000);
`,
		{ mode: 0o700 },
	);
	return { cwd, bin };
}

test("app-server publishes its child identity and keeps its lease through shutdown", async (context) => {
	const options = fixture(context);
	const root = join(options.cwd, "leases");
	const leases = createSharedLeases(root, testProcessStart);
	const request = { cwd: options.cwd, quotaGroup: "app-server" };
	const lease = leases.acquire(request)!;
	const connection = await startAppServer({ ...options, lease });
	try {
		const pid = Number(await connection.request("test/pid", {}));
		const scope = readdirSync(root)[0];
		const path = join(root, scope, "slot-0", `${lease.id}.json`);
		const record = JSON.parse(readFileSync(path, "utf8"));
		assert.equal(record.phase, "running");
		assert.ok(record.child.processStart);
		assert.deepEqual(record.child, { pid, processStart: testProcessStart(pid) });
		connection.close();
		lease.release();
		assert.equal(leases.alive(lease.id), true);
		await connection.terminated;
		assert.equal(processAlive(pid), false);
		lease.release();
		assert.equal(leases.alive(lease.id), false);
	} finally {
		connection.close();
		await connection.terminated;
		lease.release();
	}
});

test("expired unrecorded launches require a dead owner and preserve a recorded live child", (context) => {
	const { cwd } = fixture(context);
	const root = join(cwd, "leases");
	const leases = createSharedLeases(root, testProcessStart);
	const request = { cwd, quotaGroup: "app-server" };
	const launch = leases.acquire(request)!;
	const occupied = leases.acquire(request)!;
	launch.launching();
	const scope = readdirSync(root)[0];
	const path = join(root, scope, "slot-0", `${launch.id}.json`);
	const record = JSON.parse(readFileSync(path, "utf8"));
	const write = (fields: object) => writeFileSync(path, JSON.stringify({ ...record, ...fields }));
	// A mismatched start identity simulates a dead owner whose PID was reused.
	const deadOwner = { processStart: "previous-process-start" };
	const expired = { launchingAt: 0 };
	write(expired);
	assert.equal(leases.acquire(request), undefined);
	write(deadOwner);
	assert.equal(leases.acquire(request), undefined);
	write({ ...deadOwner, ...expired, child: launch.owner });
	assert.equal(leases.acquire(request), undefined);
	write({ ...deadOwner, ...expired });
	const replacement = leases.acquire(request);
	assert.ok(replacement);
	assert.notEqual(replacement.id, launch.id);
	assert.equal(processAlive(launch.owner.pid), true);
	replacement.release();
	occupied.release();
});

test("app-server without a lease supports requests without waiting for child teardown", async (context) => {
	const connection = await startAppServer(fixture(context));
	try {
		assert.equal(typeof (await connection.request("test/pid", {})), "number");
		assert.equal(connection.terminated, undefined);
	} finally {
		connection.close();
	}
	await assert.rejects(connection.request("test/closed", {}), /closed/);
});
