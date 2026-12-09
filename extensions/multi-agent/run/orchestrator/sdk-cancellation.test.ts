/**
 * Exercise the SDK attempt and receipt boundary with an interruptible query.
 * The fake query exposes teardown order without installing or launching Qoder.
 */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { shutdownAll, type QoderSdkLike } from "../../bridge/sdk-qoder.js";
import { buildReceipt } from "../../store/receipt.js";
import { runSdkAttempt } from "./sdk-attempt.js";

test(
	"SDK drains the stream after interrupt fails and records a cancelled receipt",
	{
		skip: process.platform === "win32",
	},
	async (context) => {
		const cwd = mkdtempSync(join(tmpdir(), "sdk-cancellation-"));
		context.after(async () => {
			await shutdownAll();
			rmSync(cwd, { recursive: true, force: true });
		});
		const binPath = join(cwd, "qoderclicn");
		symlinkSync(process.execPath, binPath);
		const controller = new AbortController();
		const order: string[] = [];
		let unblock!: () => void;
		const interrupted = new Promise<void>((resolve) => {
			unblock = resolve;
		});
		const sdk: QoderSdkLike = {
			accessTokenFromEnv: (name) => name,
			async startDaemon() {
				return {};
			},
			async shutdownDaemon() {},
			query() {
				return {
					async interrupt() {
						order.push("interrupt");
						unblock();
						throw new Error("fixture interrupt failed");
					},
					async *[Symbol.asyncIterator]() {
						yield { type: "system", session_id: "fixture-thread" };
						controller.abort("user");
						await interrupted;
						// Yield once during teardown so abandoning iteration early misses drain.
						yield { type: "result", is_error: true };
						order.push("drained");
					},
				};
			},
		};
		const runDir = join(cwd, "run-id");
		const { result } = await runSdkAttempt({
			agent: "qoder",
			argv: [],
			cwd,
			binPath,
			runDir,
			label: "fixture",
			sandboxLabel: "workspace-write",
			prompt: "report",
			promptViaStdin: true,
			timeoutMs: 3000,
			signal: controller.signal,
			spec: { task: "report" },
			sandbox: "workspace",
			transport: "sdk-qoder",
			loadQoder: async () => sdk,
		});
		assert.deepEqual(order, ["interrupt", "drained"]);
		assert.equal(result.status, "aborted");
		assert.equal(result.cancelReason, "user");
		assert.equal(result.bridgeError, undefined);
		const metadata = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
		assert.equal(metadata.cancelReason, "user");
		const receipt = buildReceipt(result.id, result);
		assert.equal(receipt?.status, "cancelled");
		assert.equal(receipt?.cancelReason, "user");
	},
);
