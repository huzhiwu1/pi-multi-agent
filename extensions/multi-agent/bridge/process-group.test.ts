/**
 * Use a detached CLI fixture so the PID probe covers the same cancellation path as exec.
 * The intermediate shell reaps its child even under TERM, keeping PID checks portable
 * to test hosts whose PID 1 does not promptly reap orphaned zombies.
 */
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { createAgentSpawn, type AgentExit } from "./agent-spawn.js";
import { runStatus } from "./termination.js";

test(
	"exec cancellation removes the sleeping grandchild from the process group",
	{
		skip: process.platform === "win32",
		timeout: 12_000,
	},
	async () => {
		const controller = new AbortController();
		let grandchildPid: number | undefined;
		const cli = createAgentSpawn({
			timeoutMs: 8_000,
			signal: controller.signal,
			onLine(line) {
				if (!/^\d+$/.test(line)) return;
				grandchildPid = Number(line);
				controller.abort("user");
			},
			onFinish: (exit) => finish(exit),
			onError: (error) => fail(error),
			onLaunching() {},
			onSpawned() {},
			onSpawnFailed() {},
		});
		let finish!: (exit: AgentExit) => void;
		let fail!: (error: unknown) => void;
		const exited = new Promise<AgentExit>((resolve, reject) => {
			finish = resolve;
			fail = reject;
		});
		// The PID comes from the shell that started sleep, so killing just the CLI
		// cannot satisfy the assertion. Clean up a failing fixture by PID as well.
		cli.start({
			bin: "/bin/sh",
			cwd: process.cwd(),
			promptViaStdin: false,
			prompt: "",
			argv: ["-c", `sh -c 'trap "wait; exit 0" TERM; sleep 30 & echo $!; wait' & wait`],
		});
		try {
			const exit = await exited;
			assert.ok(grandchildPid, "fixture did not report the sleeping grandchild PID");
			assert.equal(runStatus({ ...exit, capped: false, stalled: false, turnDone: false, agent: "codex" }), "aborted");
			const deadline = Date.now() + 1500;
			while (true) {
				try {
					process.kill(grandchildPid, 0);
				} catch (error) {
					assert.equal((error as NodeJS.ErrnoException).code, "ESRCH");
					grandchildPid = undefined;
					break;
				}
				assert.ok(Date.now() < deadline, `orphan still alive after exec cancellation: PID ${grandchildPid}`);
				await delay(25);
			}
		} finally {
			// finally 里不能抛：测试清理失败不该掩盖真正的断言错误（ESRCH 是"已经退出"，属正常）
			if (grandchildPid) {
				try {
					process.kill(grandchildPid, "SIGKILL");
				} catch {
					/* 已退出或无权信号：都不影响断言结论 */
				}
			}
		}
	},
);
