import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { prepareAttemptId } from "../core/run-identity.js";
import { acquireThreadLease, releaseThreadLease, threadLeaseHolder } from "./thread-lease.js";

function fixture(context: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "thread-lease-"));
	context.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

test("同 thread 只有一个 attempt 能持有 lease，旧 attempt 不能释放继任者", (context) => {
	const root = fixture(context);
	const first = acquireThreadLease({ threadId: "thread-1", attemptId: prepareAttemptId("run-1"), runDir: root }, root);
	assert.ok(first);
	assert.equal(threadLeaseHolder("thread-1", root)?.attemptId, first.attemptId);
	assert.equal(acquireThreadLease({ threadId: "thread-1", attemptId: "run-2@1-2" }, root), undefined);
	assert.equal(acquireThreadLease({ threadId: "thread-1", attemptId: first.attemptId }, root)?.attemptId, first.attemptId);
	releaseThreadLease("thread-1", "run-2@1-2", root);
	assert.equal(threadLeaseHolder("thread-1", root)?.attemptId, first.attemptId);
	releaseThreadLease("thread-1", first.attemptId, root);
	assert.equal(threadLeaseHolder("thread-1", root), undefined);
	assert.equal(existsSync(join(root, "thread-1.json")), false);
});

test("跨进程拒绝并发持有者，owner 确认退出后 lease 可回收", async (context) => {
	const root = fixture(context);
	const moduleUrl = new URL("./thread-lease.js", import.meta.url).href;
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`
		import { acquireThreadLease } from ${JSON.stringify(moduleUrl)};
		const lease = acquireThreadLease({threadId:"shared-thread",attemptId:"child@1"}, ${JSON.stringify(root)});
		if (!lease) process.exit(2);
		console.log("ready");
		setInterval(() => {}, 1000);
	`,
		],
		{ stdio: ["ignore", "pipe", "pipe"] },
	);
	let stderr = "";
	child.stderr.on("data", (chunk) => (stderr += chunk));
	await new Promise<void>((resolve, reject) => {
		child.once("error", reject);
		child.stdout.once("data", () => resolve());
	});
	context.after(() => child.kill("SIGKILL"));
	assert.equal(acquireThreadLease({ threadId: "shared-thread", attemptId: "parent@1" }, root), undefined);
	assert.equal(threadLeaseHolder("shared-thread", root)?.attemptId, "child@1");
	child.kill("SIGKILL");
	await new Promise<void>((resolve) => child.once("exit", () => resolve()));
	assert.equal(threadLeaseHolder("shared-thread", root), undefined, stderr);
	const replacement = acquireThreadLease({ threadId: "shared-thread", attemptId: "parent@2" }, root);
	assert.equal(replacement?.attemptId, "parent@2");
	releaseThreadLease("shared-thread", "parent@2", root);
	assert.deepEqual(readdirSync(root), []);
});
