/**
 * 回归：跨仓库/镜像同步不能靠每轮任务局部维护（ISSUES 2026-12-10「双仓库提交」）。
 *
 * 现场：项目 AGENTS.md 要求"每个 Python 改动都要导出到公司镜像"。agent 因此第 5 次停工要求扩白名单；
 * 主 agent 每轮照做。累积结果是镜像 HEAD 落后主项目 11 个版本，里面混着两次"为旧结构适配"的改动——
 * 既不能编译验证也不能整树 diff。根因是把**仓库级不变式**交给每个战术任务去局部满足。
 *
 * 契约：brief §3 必须明确"这类全局一致动作属于批次收尾，本轮不要做"，
 * 让 agent 有"可以不做"的授权，而不是为满足项目规则停工。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildBriefing } from "../../extensions/multi-agent/run/brief.js";

test("brief 明确：全局一致动作属于批次收尾，不是单任务义务", () => {
	const brief = buildBriefing({ task: "改点东西" } as never, "/tmp");
	assert.match(brief, /跨仓库\/镜像同步、版本登记、全量格式化/, "要点名这三类动作");
	assert.match(brief, /本轮\*\*不要\*\*做/, "要给 agent 明确的「可以不做」");
	assert.match(brief, /半同步/, "要说明局部同步的后果，否则它仍会照项目规则做");
});
