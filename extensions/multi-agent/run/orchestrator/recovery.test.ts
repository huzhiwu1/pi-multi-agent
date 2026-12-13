import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recoverTransportAndReport } from "./recovery.js";

/**
 * 已经通过 MCP 提交过合法报告 = 终态，不该再烧一轮返工。
 *
 * 现场（2026-12-10 真机）：每个 qoder 任务都多走一次 repair（模型先输出散文、后调工具，
 * 正文里又带了一段结果），一次约 3~5 credits。有了 `report.json` 就没有"格式待修"这回事了。
 */
const report = {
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

function context(runDir: string, repair: () => Promise<never>) {
	return {
		signal: undefined,
		policy: { retryTransport: true, schedulerEnabled: false },
		agent: "qoder" as const,
		hasBudget: false,
		runDir,
		attemptCount: () => 1,
		setPrompt: () => {},
		retry: async () => initial,
		repair,
		updateMeta: () => {},
	};
}

const initial = {
	status: "completed",
	lastMessage: "这是一段散文，不是 JSON",
	validation: { ok: false, repairable: true, errors: [{ code: "invalid", message: "not json" }] },
} as never;

test("report.json 合法存在 → 不触发返工", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "report.json"), JSON.stringify(report));
	let repaired = false;
	const result = await recoverTransportAndReport(
		initial,
		context(dir, async () => {
			repaired = true;
			throw new Error("不该返工");
		}) as never,
	);
	assert.equal(repaired, false, "已提交就不该再返工");
	assert.equal((result as { status: string }).status, "completed");
});

/**
 * 契约变更（B4 去硬 schema）：返工相位已删除，所以"没交 report.json 就返工一次"不再成立。
 * 锁住新契约：没有 submit_report 时**不再**派第二次（省一次真实模型调用），结论由验收与安全边界决定。
 */
test("没有 report.json 时不再触发返工（返工相位已删）", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "recovery-2-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	let repaired = false;
	await recoverTransportAndReport(
		initial,
		context(dir, async () => {
			repaired = true;
			return { ...(initial as object), lastMessage: JSON.stringify(report) } as never;
		}) as never,
	);
	assert.equal(repaired, false, "形状不再判失败，就不该为格式再派一轮");
});

/**
 * 两条返工路径都要尊重"已提交"：`recoverTransportAndReport`（exec）与 orchestrator 直接调用的
 * `repairReport`（SDK，qoder 走这条）。
 *
 * 现场（2026-12-10 真机第二次）：只补了前者，qoder 任务仍然多出 `report-repair-1/`——
 * 因为 SDK 路径压根不经过 recovery。这里的用例锁住"orchestrator 有 alreadySubmitted 短路"，
 * 写法上直接验证 `readSubmittedReport` 的判定（短路条件本身）。
 */
test("SDK 返工路径的短路条件：有合法 report.json 才跳过", async () => {
	const { readSubmittedReport } = await import("../../core/report-tool.js");
	const dir = mkdtempSync(join(tmpdir(), "sdk-repair-"));
	try {
		assert.equal(readSubmittedReport(dir), undefined, "没提交 → orchestrator 会照旧返工");
		writeFileSync(join(dir, "report.json"), JSON.stringify(report));
		assert.ok(readSubmittedReport(dir), "提交了 → orchestrator 跳过 repairReport");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
