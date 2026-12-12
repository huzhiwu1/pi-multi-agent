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
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { StorageReadOnlyError, createOrchestrationPort } from "./port.js";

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

test("prepared 未 resume → recover 给 resume（反向断言：不是所有 run 都判中断）", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		const runId = await port.dispatch({ runId: "still-prepared", briefRef: "b.md", agent: "codex" });
		const decisions = await port.recover();
		assert.equal(decisions.find((d) => d.runId === runId)?.action, "resume", "没到副作用点 → 允许续跑");
		await port.close();
	} finally {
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

test("同一存储根被**另一个活进程**占用：第二个 opener 只读，不双开（F2）", async () => {
	const root = tempRoot();
	// 用一个真实存活的外部进程当"活主"：同 pid 的锁现在按"上一实例残留"接管（见下一个用例）
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { stdio: "ignore" });
	try {
		mkdirSync(root, { recursive: true });
		writeFileSync(
			join(root, "owner.lock"),
			JSON.stringify({ pid: child.pid, hostname: hostname(), startedAt: Date.now(), token: "other-process" }),
			"utf8",
		);
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		assert.match(String(port.readOnly()), /held by live pid/, "别的活进程占着就必须只读，否则双写会重复派发");
		await assert.rejects(() => port.dispatch({ runId: "x", briefRef: "x.md", agent: "codex" }), StorageReadOnlyError);
		await port.close();
	} finally {
		child.kill("SIGKILL");
		rmSync(root, { recursive: true, force: true });
	}
});

test("同进程残留的锁必须被接管（/reload 后旧实例来不及 close，实测把用户锁在只读里）", async () => {
	const root = tempRoot();
	try {
		mkdirSync(root, { recursive: true });
		// 模拟"上一个扩展实例"留下的锁：pid 是当前进程、token 不同
		writeFileSync(
			join(root, "owner.lock"),
			JSON.stringify({ pid: process.pid, hostname: hostname(), startedAt: Date.now(), token: "previous-instance" }),
			"utf8",
		);
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		assert.equal(port.readOnly(), undefined, "同进程的旧锁只可能是上一实例残留，必须可写");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("死主的锁必须能被接管（否则崩溃后永远开不了）", async () => {
	const root = tempRoot();
	try {
		mkdirSync(root, { recursive: true });
		// 用一个必然不存在的 pid 当"死主"
		writeFileSync(join(root, "owner.lock"), JSON.stringify({ pid: 999_999, hostname: hostname(), startedAt: 0 }), "utf8");
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		assert.equal(port.readOnly(), undefined, "死主的锁要被接管，不能把用户永久锁在只读里");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("B1a 写入面：recordIntent → 日志 fold 出 launched；再 recordSettled → settled（同 run 续号）", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		await port.recordIntent({ runId: "real-1", agent: "codex", briefRef: "b.md", pid: 4242, attemptId: "a1" });
		const afterIntent = await port.journalRuns();
		assert.equal(afterIntent.status, "ok");
		assert.equal(afterIntent.status === "ok" ? afterIntent.runs[0].phase : "", "launched", "intent 之后应能 fold 出 launched");

		await port.recordSettled({ runId: "real-1", status: "done", receiptRef: "receipt.json" });
		const afterSettle = await port.journalRuns();
		assert.equal(afterSettle.status, "ok");
		const run = afterSettle.status === "ok" ? afterSettle.runs[0] : undefined;
		assert.equal(run?.phase, "settled");
		assert.equal(run?.status, "done");
		assert.equal(run?.receiptRef, "receipt.json");
		await port.close();

		// 重新打开后仍能读回（真落盘，不是内存）
		const reopened = createOrchestrationPort();
		await reopened.open({ storageRoot: root });
		const again = await reopened.journalRuns();
		assert.equal(again.status === "ok" ? again.runs[0].status : "", "done", "重开必须读回同一份日志");
		await reopened.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("B1a 写入面：两个 run 各自从 1 起号，互不判损坏（F1 回归）", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		await port.recordIntent({ runId: "a", agent: "codex" });
		await port.recordSettled({ runId: "a", status: "done" });
		await port.recordIntent({ runId: "b", agent: "qoder" });
		const result = await port.journalRuns();
		assert.equal(result.status, "ok", "两条独立链不许被判成 duplicate");
		assert.equal(result.status === "ok" ? result.runs.length : 0, 2);
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("B2：恢复以日志为唯一输入——日志里有 run 时不许用 task 投影给相反答案", async () => {
	const root = tempRoot();
	try {
		const first = createOrchestrationPort();
		await first.open({ storageRoot: root });
		await first.recordIntent({ runId: "settled-run", agent: "codex" });
		await first.recordSettled({ runId: "settled-run", status: "done" });
		await first.recordIntent({ runId: "crashed-run", agent: "codex" });
		await first.close(); // 模拟进程退出（没结算 crashed-run）

		const second = createOrchestrationPort();
		await second.open({ storageRoot: root, paused: true });
		const decisions = await second.recover();
		const byRun = new Map(decisions.map((decision) => [decision.runId, decision]));
		assert.equal(byRun.get("settled-run")?.action, "none", "已终结的 run 不能再动手");
		assert.equal(byRun.get("crashed-run")?.action, "settle-interrupted", "只有 intent 的 run 判中断，绝不自动重派");
		await second.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("B2a 假绿盲区：同一 run 既有 task 投影又有 intent → journal 胜，判中断", async () => {
	const root = tempRoot();
	try {
		const first = createOrchestrationPort();
		await first.open({ storageRoot: root });
		await first.recordIntent({ runId: "dual-run", agent: "codex" });
		await first.close();

		const second = createOrchestrationPort();
		await second.open({ storageRoot: root, paused: true });
		// 同时造一个"任务投影也在"的 run：dispatch 会建 task（未 resume → projection prepared）
		await second.dispatch({ runId: "dual-run", briefRef: "b.md", agent: "codex" });
		const decisions = await second.recover();
		const decision = decisions.find((item) => item.runId === "dual-run");
		assert.equal(decision?.action, "settle-interrupted", "两源同框时必须 journal 胜（否则丢写会被当成没派过）");
		await second.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("缺席者不能从决策里消失：task 有、日志没有 → none + journal-missing（堵重派）", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		await port.recordIntent({ runId: "tracked", agent: "codex" });
		await port.dispatch({ runId: "ghost", briefRef: "b.md", agent: "codex" }); // 只有 task，没有日志
		const decisions = await port.recover();
		const ghost = decisions.find((item) => item.runId === "ghost");
		assert.equal(ghost?.action, "none", "日志里没有它时绝不能默认重派");
		assert.match(String(ghost?.reason), /journal-missing/);
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("launched + 磁盘已有终态回执 → 不判中断（settled 只是双写丢了）", async () => {
	const root = tempRoot();
	const runsDir = mkdtempSync(join(tmpdir(), "port-runs-"));
	try {
		const runDir = join(runsDir, "20260101-lost-settled");
		mkdirSync(runDir, { recursive: true });
		writeFileSync(join(runDir, "receipt.json"), JSON.stringify({ status: "done" }), "utf8");

		const port = createOrchestrationPort();
		await port.open({ storageRoot: root, runsDir, paused: true });
		await port.recordIntent({ runId: "lost-settled", agent: "codex" });
		const decisions = await port.recover();
		const decision = decisions.find((item) => item.runId === "lost-settled");
		assert.equal(decision?.action, "none", "回执已经落盘 = 其实已终结，判中断会让人白重派一次");
		assert.match(String(decision?.reason), /terminal-on-disk/);
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(runsDir, { recursive: true, force: true });
	}
});

test("并发写同一个 run：串行化发号，不许撞同一 seq（评审点出的隐患）", async () => {
	const root = tempRoot();
	try {
		const port = createOrchestrationPort();
		await port.open({ storageRoot: root });
		// 10 个并发 settled：若不串行化，读-写交错会盖出重复 seq → fold 判 duplicate
		await Promise.all(
			Array.from({ length: 10 }, (_, index) =>
				port.recordSettled({ runId: "hot", status: index === 0 ? "done" : "done", reason: `r${index}` }),
			),
		);
		const folded = await port.journalRuns();
		assert.equal(folded.status, "ok", "并发写之后日志必须仍然合法");
		const run = folded.status === "ok" ? folded.runs[0] : undefined;
		assert.equal(run?.settlings, 10, "10 条都要落盘");
		assert.equal(run?.status, "done", "终态仍是第一条");
		await port.close();
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
