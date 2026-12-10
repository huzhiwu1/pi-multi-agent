import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { describeRunHealth, inspectRunHealth } from "./job-health.js";

/**
 * 只对"确定性信号"下结论：brief 0 字节 = 死；events 无增长 = 只提示。
 * 判错的代价不对称——把活着的任务判死会让人重派（白烧一轮），多提示一句只多看一眼。
 */
function runDir(t: { after: (fn: () => void) => void }): string {
	const dir = mkdtempSync(join(tmpdir(), "job-health-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("brief 0 字节 → 判定为死（进程没开始）", (t) => {
	const dir = runDir(t);
	writeFileSync(join(dir, "briefing.md"), "");
	const health = inspectRunHealth(dir, Date.now(), Date.now() - 1000);
	assert.equal(health?.kind, "dead");
	assert.match(String(health?.reason), /0 字节/);
	assert.match(describeRunHealth(health!), /不要等它/);
});

test("brief 缺失 → 也判定为死（派发未完成）", (t) => {
	const dir = runDir(t);
	assert.equal(inspectRunHealth(dir)?.kind, "dead");
});

test("events 0 字节且已过 grace → 只提示，不判死", (t) => {
	const dir = runDir(t);
	writeFileSync(join(dir, "briefing.md"), "non-empty brief");
	writeFileSync(join(dir, "events.jsonl"), "");
	const health = inspectRunHealth(dir, Date.now(), Date.now() - 120_000);
	assert.equal(health?.kind, "suspect");
	assert.match(String(health?.reason), /0 字节/);
	assert.match(describeRunHealth(health!), /先 ps 确认/);
});

test("正常在跑（events 有内容且新鲜）→ 不给提示", (t) => {
	const dir = runDir(t);
	writeFileSync(join(dir, "briefing.md"), "brief");
	writeFileSync(join(dir, "events.jsonl"), '{"type":"turn.started"}\n');
	assert.equal(inspectRunHealth(dir, Date.now(), Date.now() - 5000), undefined);
});
