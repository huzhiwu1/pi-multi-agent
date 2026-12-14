import assert from "node:assert/strict";
import { test } from "node:test";
import { buildDelegationSection, registerPrompts } from "./prompts.js";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
/**
 * 注入内容是**行为契约**：模型怎么派、什么时候停、答不上来怎么办，全由这段决定。
 *
 * 之前零测试引用：改了措辞没人拦，而措辞错了不会报错——只会让模型安静地做错事
 * （实测：section 里少写"先自己答"，外部 agent 的提问全被推给用户）。
 */
// node:test 的用例执行顺序不保证，且并发跑：每个用例自己取一次，不共享可变状态。
async function readSection(): Promise<string> {
	const handlers: ((event: unknown) => Promise<void>)[] = [];
	registerPrompts(
		{ on: (_e: string, handler: (event: unknown) => Promise<void>) => handlers.push(handler) } as unknown as ExtensionAPI,
		{} as ExtensionState,
	);
	const event = { systemPromptOptions: { sections: {} as Record<string, string> } };
	await handlers[0](event);
	// section 存的是**已拼好的字符串**（prompts.ts 末尾 .join("\n")），不是数组
	return event.systemPromptOptions.sections["codex-delegation"] ?? "";
}
test("section 覆盖三条主路径：派发判据、反向提问、答不上来的三级策略", async () => {
	const section = await readSection();
	assert.match(section, /## 什么时候派/, "缺派发判据");
	assert.match(section, /## 它会反过来问你/, "缺反向提问");
	assert.match(section, /## 答不上来时（三级策略）/, "缺三级策略");
	// 三级策略必须写全：自己查 → 派侦察兵 → 问用户
	assert.match(section, /自己查/, "缺「自己查」这一级");
	assert.match(section, /侦察兵/, "缺「派侦察兵」这一级");
	assert.match(section, /ask_user/, "缺「问用户」这一级");
});
test("判据只写一次：不在 section 里重复描述", async () => {
	const section = await readSection();
	const hits = section.match(/≥3 个文件/g) ?? [];
	assert.equal(hits.length, 1, "判据在 section 里只该出现一次");
});
test("section 写明提问不阻塞、可搁置；且不许把 agent 的问题甩给用户", async () => {
	const section = await readSection();
	assert.match(section, /不阻塞|一直搁置|放很久/, "必须告诉模型：等待答复不阻塞它继续干活");
	// 契约变更（2026-12-13 用户裁决）：agent 的问题一律 Pi 答；要人拍板的由 Pi 用 ask_user 重写后再问。
	assert.match(section, /不许直接推给用户/, "要明写这条规矩，否则模型会照着旧行为转发");
	assert.match(section, /必须你自己重写/, "问人时必须由 Pi 补背景，不许转发原话");
});
/**
 * 选路小节只能列「本机有什么」，不能带任何偏向或机器特定的事实。
 *
 * 反馈收敛过程：
 * ①「一天没派过 qoder」→ 我加了 agent 级判据；
 * ②「三个 qoder 账户只动了一个」→ 我加了"并行批次请分账户"；
 * ③「账户分配让模型自己判断，你别有偏向」→ 去掉指令；
 * ④「你的模型/上下文/重报经验是我个人情况，别人不一样」→ 连"能力面与实测限制"也去掉，
 *    只留：有哪些 agent、什么模型、什么 effort、多大上下文——这些由 schema 清单给出。
 *
 * 所以这里既断言"事实与机制在场"，也断言"倾向与机器特定内容不在场"。
 */
test("只列本机有什么（agent/模型/effort/上下文），不含推荐与机器特定事实", async () => {
	const section = await readSection();
	assert.match(section, /## 用哪个 agent \/ 哪个账户/, "缺选路小节");
	// 事实来源：交给 schema 清单，不在提示词里写死模型名
	assert.match(section, /「本机已注册」/, "必须指到清单");
	assert.match(section, /思考强度（effort）与上下文窗口/, "必须说明清单里有哪些字段");
	assert.match(section, /以那份清单为准/, "必须以清单为准");
	// 机制
	assert.match(section, /不写 `profile` = 该 agent 的默认账户/);
	assert.match(section, /各自独立额度与限流/);
	// 明确不含推荐
	assert.match(section, /这一节不含推荐/);
	assert.match(section, /自己判断/);
	// 反向断言：不许出现机器特定 / 倾向性内容
	assert.doesNotMatch(section, /qoder-fe|qoder-be|DeepSeek|GLM|Qwen/, "不许写具体模型名（各家注册的都不一样）");
	assert.doesNotMatch(section, /1M 上下文|约 40 次|工具调用上限/, "不许写本机实测的限制");
	assert.doesNotMatch(section, /请分账户|不要都堆给默认那个|更适合|别用 .* 干/, "不许写倾向性指令");
	// 仍然保留用户优先与失败即换
	assert.match(section, /用户点名/);
	assert.match(section, /连续失败 2 次/);
});

test("选路判据只写一次（避免与 schema description 打架）", async () => {
	const section = await readSection();
	assert.equal((section.match(/## 用哪个 agent/g) ?? []).length, 1);
});

/**
 * 主动提议：用户没提"用多 agent"时也要把话说到。
 *
 * 现场（`live-dm-research` 会话 2026-12-10 02:18–02:43）：连着 5 轮「看项目 / 查文档 / 改工作流 / 修凭证」，
 * 任务横跨后端、前端、coze 工作流三个仓库，Pi 全程自己干；直到用户说「你怎么没有使用多agent开发」
 * 才在下一轮派了 3 个任务。根因是注入文案只写「命中判据就派」，没写「要主动提议」——
 * 而用户自己的 AGENTS.md 里有一条强得多的「能自己做就别派」，两边叠加，默认就变成自己硬啃。
 */
test("要求跨过判据时主动提议派发，而不是默默自己干", async () => {
	const section = await readSection();
	assert.match(section, /## 主动提议/, "缺主动提议小节");
	assert.match(section, /用户没提「用多 agent」不代表不想用/);
	assert.match(section, /这活适合派给/, "必须给出可以直接说的一句话");
	assert.match(section, /用户点头就派|明确说"自己做"就自己做|自己做就自己做/, "要写清用户否决时怎么办");
	assert.match(section, /不要反复提议/, "不允许反复纠缠");
});

/**
 * 新能力的可发现性：宿主必须知道"有这个东西、什么时候用、怎么用"。
 *
 * 用户要求：功能实现了就要让宿主知道。讨论默认关，所以提示词必须同时说清
 * **本机是否开启**（否则 Pi 会一头撞在拒绝上）与**拿到结果后必须裁决**（否则讨论挂住没人结案）。
 */
test("讨论能力写进注入文案：本机开关状态、用法、以及'必须裁决'", async () => {
	const section = await readSection();
	assert.match(section, /## 多 agent 讨论（discuss）/);
	assert.match(section, /本机状态：/, "必须告诉宿主本机开没开");
	assert.match(section, /discuss\(\{ problem, options, criteria, must_answer/, "要给可照抄的调用形状");
	assert.match(section, /两两模型不同/, "要说明参与者约束");
	assert.match(section, /discuss_decide/, "必须说明拿到纪要后要落盘裁决");
	assert.match(section, /awaiting-decision/, "要说明不裁决会停在待裁决");
	assert.match(section, /规则聚合/, "要说明超时会由规则聚合接管");
});

/**
 * 主 agent 收到 awaiting 的默认动作：自己答 + 立刻续跑。
 *
 * 用户反馈的浪费正是"外部 agent 说缺东西就结束"——如果主 agent 还把问题晾着或转给人，
 * 一轮派发的成本就白花了。这条规则必须写进注入文案。
 */
test("写明 awaiting 要默认自己答并立刻续跑，而不是转给用户", async () => {
	const section = await readSection();
	assert.match(section, /## 外部 agent 停下来问：默认自己答，并立刻续跑/);
	assert.match(section, /codex_answer/, "要给出续跑工具");
	assert.match(section, /只有「产品取舍/, "只有产品取舍才问人");
	assert.match(section, /roots` \/ `sandbox/, "权限类问题要在续跑时放开范围");
	assert.match(section, /说明是\*\*你没写清\*\*|你没写清/, "brief 没写清要补一句而不是重派");
});

/**
 * 等待不该由主 agent 花时间：完成事件应该主动唤醒它。
 *
 * 现场（用户观察）：主 agent 派出外部 agent 后用 `sleep` / 轮询等它，睡过头就白等、
 * 睡不够就多查几次。而 Pi 的循环本来支持"空闲时停住，直到有新消息"——
 * 扩展已经用 `sendMessage({ triggerTurn: true })` 做主动投递，问题只是**没人告诉主 agent 别睡**。
 */
test("写明：不要 sleep 轮询，长任务 detach + wakeOn=done 等唤醒", async () => {
	const section = await readSection();
	assert.match(section, /## 等待：不要 sleep 轮询/);
	assert.match(section, /不要 `bash sleep`/, "要点名禁止手段");
	assert.match(section, /直接结束这一轮/, "正确姿势是结束这一轮，等唤醒");
	assert.match(section, /wakeOn=done/, "要说明默认就会唤醒");
	assert.match(section, /主动唤醒|主动投递/, "说明由谁唤醒");
});

/**
 * 能力地图的机器闸门（2026-12-14）。
 *
 * 现场：`needs`(DAG) / `codex_plan` / `withMcp` / `submit_report` 四个能力都已上线，
 * 但在注入文本里 grep 计数全是 0 —— Pi 不知道它们存在，工具写了也白写。
 * 这条用例锁的不是"字符串里有这几个词"，而是**每个能力都有一句可执行的判据**
 * （什么时候用、前提是什么、归谁用），否则下次仍然会漏。
 */
test("注入段必须包含全部能力地图：DAG/两阶段/withMcp/submit_report/白板归属", () => {
	const section = buildDelegationSection({ capabilityFacts: ["## 本机事实", "- codex: gpt-x"], routingRule: [], discussOn: false });
	const required: [string, RegExp][] = [
		["DAG 依赖", /needs: \["<id>"\]/],
		["DAG 的 P0 前提", /sandbox: "read"/],
		["两阶段计划", /planOnly: true/],
		["计划审批入口", /codex_plan\(\{action:"inspect"\|"approve"\|"reject"\}\)/],
		["withMcp 只对 qoder", /codex 只审计不投递/],
		["submit_report 归属", /submit_report/],
		["白板不是 Pi 的工具", /你自己没有这个工具/],
	];
	for (const [label, pattern] of required) assert.match(section, pattern, `注入里缺少「${label}」的判据：Pi 不会用这个能力`);
	// 反向断言：能力事实真的被拼进去了（否则抽函数时容易把这段弄丢）
	assert.match(section, /## 本机事实/);
});
