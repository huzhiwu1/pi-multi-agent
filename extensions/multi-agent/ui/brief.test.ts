import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { buildBriefing } from "./brief.js";

test("buildBriefing includes all seven sections, machine contract, file range and worktree", () => {
	const cwd = mkdtempSync(join(tmpdir(), "brief-unit-"));
	try {
		const file = join(cwd, "input.ts");
		writeFileSync(file, "first\nsecond\nthird\n");
		const brief = buildBriefing(
			{
				task: "  实现目标  ",
				agent: "qoder",
				files: [`${file}:2-3`],
				acceptance: ["跑通测试"],
				constraints: ["保留行为"],
				context: "已知证据",
				maxTools: 5,
			},
			cwd,
			"thread",
			"/worktree",
		);
		for (let i = 1; i <= 7; i++) assert.match(brief, new RegExp(`## ${i} `));
		assert.match(brief, /## 7\.1 最终答复的机器契约/);
		assert.match(brief, /`changedFiles`.*`tests`.*`blocker`.*`nextStep`/);
		assert.match(brief, /## 4\.1 你在隔离 worktree 里/);
		assert.match(brief, /工作副本：`\/worktree`/);
		assert.match(brief, /本任务重点涉及.*input\.ts/);
		assert.match(brief, /second\nthird/);
		assert.match(brief, /工具调用超过 5 次/);
		assert.match(brief, /不要派生子 agent/);
		assert.match(brief, /已知证据/);
		assert.match(brief, /既有会话 `thread` 的后续/);
		assert.match(brief, /非 git 仓库/);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
test("§3 改为拒绝表：仓库内自由改动，files/creates 只作为起点提示", () => {
	const brief = buildBriefing({ task: "新建一份设计文档", creates: ["docs/NEW.md:1-20"], files: ["src/a.ts"] }, "/tmp");
	// 关键：不再出现"只改这些路径"这种停工型措辞
	assert.doesNotMatch(brief, /只改这些路径/);
	assert.match(brief, /仓库内任意文件/);
	assert.match(brief, /计划新建：docs\/NEW\.md/);
	assert.match(brief, /本任务重点涉及（摘录已注入 brief）：docs\/NEW\.md、src\/a\.ts|本任务重点涉及.*src\/a\.ts/);
	assert.match(brief, /changedFiles/);
});
test("buildBriefing keeps default constraints and omits optional worktree/resume sections", () => {
	const brief = buildBriefing({ task: "只读调查" }, "/tmp");
	assert.match(brief, /仓库内任意文件/);
	assert.match(brief, /改动任务跑一次仓库现有命令/);
	assert.match(brief, /无；需要时自行读取仓库/);
	assert.doesNotMatch(brief, /## 4\.1|## 8 会话|不要派生子 agent/);
});

test("buildBriefing 写入时间预算与验证容错规则（避免为跑不了的验证把结论作废）", () => {
	const brief = buildBriefing({ task: "定位 6-13 秒耗时来源", timeoutSec: 600 }, "/tmp");
	// 预算按 timeoutSec 换算成分钟，agent 才知道该在什么时候收尾
	assert.match(brief, /时间预算 10 分钟（硬上限）/);
	// 外部环境跑不了测试时必须给出可执行的降级路径，而不是把整次派发标成 blocked
	assert.match(brief, /验证命令跑不起来（缺依赖\/缺环境）不等于任务失败/);
	assert.match(brief, /blocker` 写「验证未运行」/);
	// 重复探索是实测最贵的浪费（一次派发 166 万输入 token）
	assert.match(brief, /禁止全仓扫描\/通读/);
	assert.match(brief, /只跑验收标准里的命令/);
});

/**
 * 派发方声明的 `roots` 必须出现在 brief 的约束节里。
 *
 * 现场（I-030，live-dm-research）：任务要求把报表写到 `/tmp/dm-qa-synonyms.csv`，
 * 派发方传了 `roots:["/tmp"]`，但 brief §3 只写"仓库内任意文件"——agent 连续两轮停在
 * 「第 1 节要交付 /tmp 文件，第 3 节只列仓库内路径」，白跑 30~60s × 2。
 * "允许写"和"简报说允许写"是两套口径时，agent 只能按简报办事，所以必须写进 §3。
 */
test("roots 会写进 §3 约束，agent 不必再猜能不能写仓库外", () => {
	const brief = buildBriefing({ task: "把报表写到 /tmp/report.csv", roots: ["/tmp"] } as any, "/tmp");
	assert.match(brief, /允许写到这些仓库外的根/);
	assert.match(brief, /\/tmp/);
});

/**
 * 外部 agent "缺什么就直接结束"是高成本的失败模式。
 *
 * 现场（用户反馈）：派一轮任务，agent 报「缺少 X 权限/不清楚 Y」然后直接收工，
 * 主 agent 要重派或自己做——比"问一句"贵得多。根因是 brief 只说"写进 blocker 收工"，
 * 没说"问一句会立刻得到回答并续跑，上下文不丢"。
 */
test("brief 要求：先自己查 → 再向 Pi 追问（会立刻续跑）→ 最后才是留给人", () => {
	const brief = buildBriefing({ task: "改点东西" } as never, "/tmp");
	assert.match(brief, /先自己查/);
	assert.match(brief, /这不是失败，Pi 会立刻回答并 resume 同一会话续跑/, "必须说明追问不浪费这一轮");
	assert.match(brief, /不要因为信息不全就直接判定任务失败/);
	assert.match(brief, /产品取舍 \/ 外部凭据 \/ 删数据/, "哪些才该留给人");
});

/**
 * 「改 A 就同步镜像 B」不能靠每轮任务局部维护。
 *
 * 现场（qlchat-wxwork-tool）：agent 第 5 次因"仓库要求同步公司镜像"停工；主 agent 为它扩白名单。
 * 累积结果是镜像落后主项目 11 个版本、混着两次为旧结构做的适配——既不能编译也不能 diff。
 * 根因是把仓库级不变式交给每个战术任务去局部满足。
 */
test("brief 说明：跨仓库/镜像同步属于批次收尾，不是单任务义务", () => {
	const brief = buildBriefing({ task: "改点东西" } as never, "/tmp");
	assert.match(brief, /跨仓库\/镜像同步、版本登记、全量格式化/);
	assert.match(brief, /本轮\*\*不要\*\*做/, "要给 agent 明确的「可以不做」");
	assert.match(brief, /半同步/, "要说明为什么（局部同步只会得到半同步）");
});
