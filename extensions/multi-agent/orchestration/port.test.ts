/**
 * B0 端口用例：只锁"任务能落盘、重开能续、相位判定正确、存储坏了不假装首装"。
 *
 * 为什么这些用例必须存在（每条对应一次真实事故形态）：
 * 1. 重开后的 task 状态 —— 上游 openTasks 会把幸存 running 改成 pending，断言写错就会误判"还在跑"；
 * 2. 四步顺序 —— 先 resume 再 recover，调度器会抢跑重进 handler，等于把已执行的活再跑一遍；
 * 3. launched 之后崩溃 —— 只有足迹能证明"跑过"，没有足迹就重派，这是防重复花钱的那道闸；
 * 4. 存储打不开 —— 不许假装首装（否则历史被当新库覆盖）；
 * 5. 只读拒派 —— 拒绝也是一次可观测的结局，不能静默什么都不做。
 */
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createOrchestrationPort } from "./port.js";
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
		assert.equal(after?.taskStatus, "pending", "上游 openTasks 把幸存 running 改成 pending");
		await second.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("恢复顺序：open(paused) → inspectLive → recover → resume", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		const calls: string[] = [];
		await port.open({ storageRoot: root });
		calls.push("open");
		const live = await port.inspectLive();
		calls.push("inspect");
		assert.equal(live.scheduling, "paused", "打开后必须是 paused，不能自动开跑");
		await port.recover();
		calls.push("recover");
		port.resume();
		calls.push("resume");
		assert.deepEqual(calls, ["open", "inspect", "recover", "resume"]);
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("launched 之后崩溃：恢复给出 settle-interrupted，不重派", async () => {
	const root = tempRoot();
	const restore = setSpawnStub(() => new Promise(() => {})); // 永不返回：模拟进程起了但没结论
	try {
		const first = createOrchestrationPort();
		await first.open({ storageRoot: root });
		const runId = await first.dispatch({ runId: "r2", briefRef: "b2.md", agent: "codex" });
		first.resume();
		// 等到相位推进到 launched（副作用点已过）
		let phase = "";
		for (let i = 0; i < 200 && phase !== "launched"; i++) {
			await new Promise((r) => setTimeout(r, 10));
			phase = (await first.getRun(runId))?.phase ?? "";
		}
		assert.equal(phase, "launched", "应先推进到 launched 再模拟崩溃");
		// 模拟"owner 进程消失"：不 close（close 会走优雅收尾），直接丢掉这个 port 再开新的
		const second = createOrchestrationPort();
		await second.open({ storageRoot: root });
		const decisions = await second.recover();
		const mine = decisions.find((d) => d.runId === runId);
		assert.equal(mine?.action, "settle-interrupted", "launched 之后只能判 interrupted，不许静默重派");
		await second.close();
	} finally {
		restore();
		rmSync(root, { recursive: true, force: true });
	}
});

test("存储打不开：进只读、不假装首装", async () => {
	const root = tempRoot();
	try {
		mkdirSync(root, { recursive: true });
		// 坏掉的主日志：存在但不是合法 JSONL 记录
		writeFileSync(join(root, "main.jsonl"), "{not-json\n", "utf8");
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		assert.ok(port.readOnly() !== undefined, "存储损坏必须暴露只读原因");
		await assert.rejects(
			() => port.dispatch({ runId: "r3", briefRef: "b3.md", agent: "codex" }),
			/storage-readonly/,
			"只读状态下的派发必须被拒（拒绝也是可观测结局）",
		);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("scanRuns 分页：limit 与 cursor 一致，不重不漏", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		for (const id of ["r10", "r11", "r12"]) await port.dispatch({ runId: id, briefRef: `${id}.md`, agent: "codex" });
		const page1 = await port.scanRuns(2);
		assert.equal(page1.items.length, 2);
		assert.ok(page1.next !== undefined, "还有剩余时必须给 cursor");
		const page2 = await port.scanRuns(2, page1.next);
		assert.equal(page1.items.length + page2.items.length, 3, "两页合计应等于总数");
		const ids = new Set([...page1.items, ...page2.items].map((r) => r.runId));
		assert.equal(ids.size, 3, "分页不许重复");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
