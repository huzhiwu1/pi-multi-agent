/**
 * B0 端口用例。每条都设计成**可证伪**：实现写错就会红，而不是"测试自己验证自己"。
 *
 * 评审打回过两条假绿，这里已改：
 * - 顺序用例：不再记录测试自己的调用顺序，而是断言"resume 之后再调 recover 必须抛错"（实现没闸就红）；
 * - 崩溃用例：除了 launched → settle-interrupted，还加了反向断言 prepared → resume
 *   （否则"对任何 run 都返回 settle-interrupted"也能全绿）。
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StorageReadOnlyError, createOrchestrationPort } from "./port.js";
import { setSpawnStub } from "./dispatch-task.js";

const tempRoot = (): string => mkdtempSync(join(tmpdir(), "b0-port-"));

test("dispatch 之后重开：任务在 pending、checkpoint 不变（不是 running）", async () => {
	const root = tempRoot();
	try {
		const first = createOrchestrationPort();
		await first.open({ storageRoot: root });
		const runId = await first.dispatch({ runId: "r1", briefRef: "b1.md", agent: "codex" });
		const before = await first.getRun(runId);
		assert.equal(before?.phase, "prepared", "派发后相位应为 prepared（intent 已落盘、未起进程）");
		await first.close();

		const second = createOrchestrationPort();
		await second.open({ storageRoot: root });
		const after = await second.getRun(runId);
		assert.equal(after?.phase, "prepared", "重开后相位必须保留");
		assert.equal(after?.attemptId, before?.attemptId, "attemptId 必须沿用，否则幂等键会变");
		assert.equal(after?.displayStatus, "pending", "上游 openTasks 把幸存 running 改成 pending（展示字段）");
		await second.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("runId 用调用方给的键：dispatch 返回它、getRun 能查到（不是上游 task id）", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		const returned = await port.dispatch({ runId: "order-page-42", briefRef: "b.md", agent: "codex" });
		assert.equal(returned, "order-page-42", "返回的必须是调用方的幂等键，否则 B1 幂等会两套");
		const found = await port.getRun("order-page-42");
		assert.ok(found !== undefined, "按调用方 runId 必须能查到");
		assert.equal(found?.runId, "order-page-42");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("恢复顺序可证伪：resume 之后再调 recover 必须抛错", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		const live = await port.inspectLive();
		assert.equal(live.scheduling, "paused", "打开后必须是 paused，不能自动开跑");
		await port.recover();
		port.resume();
		await assert.rejects(() => port.recover(), /must run before resume/, "顺序错了必须显式失败，不能静默");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("launched 之后崩溃 → settle-interrupted；prepared 崩溃 → resume（反向断言）", async () => {
	const root = tempRoot();
	const restore = setSpawnStub(() => new Promise(() => {})); // 永不返回：模拟进程起了但没结论
	try {
		const first = createOrchestrationPort();
		await first.open({ storageRoot: root });
		const launchedRun = await first.dispatch({ runId: "will-launch", briefRef: "a.md", agent: "codex" });
		first.resume();
		let phase = "";
		for (let i = 0; i < 200 && phase !== "launched"; i++) {
			await new Promise((r) => setTimeout(r, 10));
			phase = (await first.getRun(launchedRun))?.phase ?? "";
		}
		assert.equal(phase, "launched", "应先推进到 launched 再模拟崩溃");

		// 第二个 port 不 resume：先派一个 prepared 的任务，用来验反向断言
		const second = createOrchestrationPort();
		await second.open({ storageRoot: root });
		const preparedRun = await second.dispatch({ runId: "still-prepared", briefRef: "b.md", agent: "codex" });
		const decisions = await second.recover();
		assert.equal(decisions.find((d) => d.runId === launchedRun)?.action, "settle-interrupted", "副作用可能已发生 → 只能判中断");
		assert.equal(decisions.find((d) => d.runId === preparedRun)?.action, "resume", "没到副作用点 → 允许续跑");
		await second.close();
	} finally {
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("日志不完整：任何 run 都不许恢复，只给一条全局决策", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		await port.dispatch({ runId: "r-gap", briefRef: "g.md", agent: "codex" });
		const decisions = await port.recover({ logIncomplete: "seq gap at 2" });
		assert.equal(decisions.length, 1, "不完整时只返回全局决策，不逐 run 给动作");
		assert.equal(decisions[0].action, "none");
		assert.match(decisions[0].reason, /log-incomplete/, "禁止重派必须写进 reason");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("存储打不开：进只读，且所有读写都抛（不许静默返回空结果）", async () => {
	const root = tempRoot();
	try {
		mkdirSync(root, { recursive: true });
		writeFileSync(join(root, "main.jsonl"), "{not-json\n", "utf8");
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		assert.ok(port.readOnly() !== undefined, "存储损坏必须暴露只读原因");
		await assert.rejects(() => port.inspectLive(), StorageReadOnlyError, "读也必须抛，不能返回空");
		await assert.rejects(() => port.recover(), StorageReadOnlyError);
		await assert.rejects(() => port.dispatch({ runId: "r3", briefRef: "b3.md", agent: "codex" }), StorageReadOnlyError);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("分页：两页按顺序衔接、不重不漏；二次 open 必须抛错", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		for (const id of ["p1", "p2", "p3"]) await port.dispatch({ runId: id, briefRef: `${id}.md`, agent: "codex" });
		const page1 = await port.scanRuns(2);
		assert.equal(page1.items.length, 2);
		assert.ok(page1.next !== undefined, "还有剩余时必须给 cursor");
		const page2 = await port.scanRuns(2, page1.next);
		assert.equal(page1.items.length + page2.items.length, 3, "两页合计应等于总数");
		assert.deepEqual(
			[...page1.items, ...page2.items].map((r) => r.runId),
			["p1", "p2", "p3"],
			"分页必须保持创建顺序（只验数量会让换序实现也通过）",
		);
		await assert.rejects(() => port.open({ storageRoot: root }), /already open/, "二次 open 必须失败，否则旧 harness 泄漏");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("真 SIGKILL：子进程被 kill -9 后重开，存储仍可打开且判 settle-interrupted", async () => {
	const root = tempRoot();
	try {
		// 子进程：开端口 → 派发 → resume（任务卡在 launched，因为 spawnStub 永不返回）→ 等被杀
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`import { createOrchestrationPort } from ${JSON.stringify(new URL("./port.js", import.meta.url).href)};\n` +
					`import { setSpawnStub } from ${JSON.stringify(new URL("./dispatch-task.js", import.meta.url).href)};\n` +
					`setSpawnStub(() => new Promise(() => {}));\n` +
					`const p = createOrchestrationPort();\n` +
					`await p.open({ storageRoot: ${JSON.stringify(root)} });\n` +
					`await p.dispatch({ runId: "killed", briefRef: "k.md", agent: "codex" });\n` +
					`p.resume();\n` +
					`for (let i = 0; i < 500; i++) { const r = await p.getRun("killed"); if (r?.phase === "launched") { console.log("READY"); break; } await new Promise((r) => setTimeout(r, 10)); }\n` +
					`await new Promise(() => {});\n`,
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);
		const ready = await new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error("child did not reach launched in time")), 20_000);
			child.stdout?.on("data", (chunk: Buffer) => {
				if (chunk.toString().includes("READY")) {
					clearTimeout(timer);
					resolve("READY");
				}
			});
			child.on("exit", (code) => reject(new Error(`child exited early: ${code}`)));
		});
		assert.equal(ready, "READY");
		child.kill("SIGKILL"); // 真杀：不走 close()、不 flush 优雅收尾
		await new Promise<void>((resolve) => child.on("exit", () => resolve()));

		const reopened = createOrchestrationPort();
		await reopened.open({ storageRoot: root }); // 若后端被 poison 或 EOF 半行导致打不开，这里就红
		const run = await reopened.getRun("killed");
		assert.equal(run?.phase, "launched", "kill -9 之后相位必须仍可读回（不丢终态前的事实）");
		assert.equal(run?.displayStatus, "pending", "上游 openTasks 把幸存 running 改成 pending");
		const decisions = await reopened.recover();
		assert.equal(decisions.find((d) => d.runId === "killed")?.action, "settle-interrupted", "被杀的 launched 只能判中断");
		await reopened.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
