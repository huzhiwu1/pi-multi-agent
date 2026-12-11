import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { submitPlan } from "../run/plan-approval.js";
import { registerPlanTool } from "./plan-tool.js";

/**
 * 评审 P1：审批流有状态机、ControlService 也登记了，但**没有任何生产入口**——
 * 命令与工具都没接，等于"实现了没人能用"。这里锁住工具的三条分支。
 */
function tool() {
	let registered:
		| {
				execute: (
					id: string,
					p: { run: string; action: string; reason?: string },
				) => Promise<{ content: { text: string }[]; details: { ok?: boolean } }>;
		  }
		| undefined;
	registerPlanTool({
		registerTool: (entry: { name: string }) => {
			if (entry.name === "codex_plan") registered = entry as never;
		},
	} as never);
	return registered!;
}

function dir(t: { after: (fn: () => void) => void }) {
	const d = mkdtempSync(join(tmpdir(), "plan-tool-"));
	t.after(() => rmSync(d, { recursive: true, force: true }));
	return d;
}

test("inspect：没有计划时说明原因，不抛错", async (t) => {
	const d = dir(t);
	const out = await tool().execute("1", { run: d, action: "inspect" });
	assert.match(out.content[0].text, /没有 plan\.json/);
});

test("approve：提交后批准成功；再 inspect 显示已批准", async (t) => {
	const d = dir(t);
	submitPlan(d, "1. 改 a.ts");
	assert.match((await tool().execute("1", { run: d, action: "approve" })).content[0].text, /已批准/);
	assert.match((await tool().execute("1", { run: d, action: "inspect" })).content[0].text, /已批准=true/);
});

test("reject 缺理由 → 拒绝执行并给出要求（理由必须可执行）", async (t) => {
	const d = dir(t);
	submitPlan(d, "p");
	const out = await tool().execute("1", { run: d, action: "reject" });
	assert.match(out.content[0].text, /reject 需要 reason/);
	assert.equal(out.details.ok, false);
});
