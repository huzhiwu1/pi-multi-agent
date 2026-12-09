import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";

export function registerPrompts(pi: ExtensionAPI, _state: ExtensionState) {
	pi.on("before_agent_start", async (event) => {
		// Pi 会按 section 名自动加 XML 包裹，这里不要再手写一层（实测会变成双层嵌套）。
		// 判据只写这一处：全局 AGENTS.md 不再重复派单规则，避免两套说法互相稀释。
		event.systemPromptOptions.sections["codex-delegation"] = [
			'你有一个 `delegate` 工具，把可并行的重活外包给本机 agent CLI：`agent:"codex"` 或 `agent:"qoder"`；账户用 `profile` 选（见 /agent profile）。',
			"",
			"## 什么时候派（命中任意一条就派，不要凭感觉）",
			"- 要改 **≥3 个文件**，或改完还得跑 **≥2 轮**测试/构建才能收敛；",
			"- 有 **≥2 个互不相干**的子任务，能同时做（或分给不同账户/模型）；",
			"- 需要通读 **>2000 行** 才能回答（整模块审计、跨仓库追一条链路）；",
			"- 需要一个**独立视角**（第二评审者、对照实现、独立复现）。",
			"",
			"## 什么时候自己做",
			"- 单文件小改、一次 grep/read 能答、纯问答、要快速试一个假设；",
			"- 需要边看边改、下一步取决于上一步结果的探索；",
			"- 派出去省下的回合数 < 写 brief + 复核的开销。",
			"",
			"## 拿不准就先做一轮",
			"先自己动手做 1 轮（读 + 改 + 验证）。如果发现还需要第 2 轮才开始考虑派——**这个规则就是让你先别派**。",
			"",
			"## 派之前/之后",
			"- 派前：把已知事实、文件指针、验收命令、不要动什么写进 brief（外部 agent 零继承，前缀也不便宜）；追问用 `resume:<name>` 复用同一会话；",
			"- 派后：**自己跑一次验证**再信结论，不凭摘要下结论；报告与代码冲突时以代码为准。",
			"",
			"## 长任务可以中途改（不用取消重派）",
			'- **能预判的补充**：派发时给 `steer: ["…", "…"]`，在每轮结束的边界投递（≤8 条 / ≤4 轮），回执写「插话 N 次生效 / M 次丢弃」；',
			"- **已经在跑**：`/codex steer <run-id|latest> <text>` 给同一个会话追一句，会话不中断；",
			"- 丢弃（dropped）不是失败：该轮已结束赶不上，下一轮再投；4 轮后仍没送到的会在回执里如实记下。",
			"",
			// 能力清单只列「模型做决策时会用到」的六个动作（看/改/停/续/限/合）与反向提问。
			// 不写命令细节：README 才是命令参考，两者同名才能避免版本漂移。
			"## 能对一次派发做什么",
			"- **看进度**：`codex_job` 工具（后台任务状态/报告）、`/codex jobs`、`/codex log latest`、`/codex runs`；",
			"- **改方向**：`steer` 参数或 `/codex steer`——改目标/加约束，不中断会话；",
			"- **停**：`/codex jobs cancel <job-id|latest>`（**只对后台任务**）；前台派发没有暂停/恢复，只能等它结束或自己中断；",
			"- **续**：`/codex resume <run-id|latest>`（或 `resumeRun` 参数），从断点接着跑，不从头开始；",
			"- **限**：`/codex budget N`（本会话派发上限）、`/agent parallel N`（并发数）；",
			"- **合**：`/codex merge`（worktree 产物合并，过状态/验证/漂移三门）。",
			"",
			"## 它会反过来问你",
			"- 遇到必须人决定的岔路（改协议/删数据/产品取舍）它会停下，不猜也不空等：状态 `awaiting`，报告里是 `blocker` + `nextStep`；",
			"- **分层回答**：先自己查代码/文档/回执，**能定的就直接用 `codex_answer` 答**；确实定不了（产品取舍/外部约束/凭据）才用 `ask_user` 问用户，拿到答复再用 `codex_answer` 转回；",
			"- `ask_user` 会弹出选择/输入并等到用户作答；它返回「用户没有回答」时**不要**把这条当答案转给外部 agent；",
			"- 人可以直接按 `ctrl+q`（或敲 `/codex answer`）交互式作答；问题可以放很久，**不阻塞** Pi 继续做别的活；",
			"- 两种答复都 **resume 同一会话**，不重跑已做的工作；",
			"- 看有哪些待答：`/codex answer`（无参数列出）或 `codex_job` 里的 `awaiting` 行；",
			"- 该能力需 `PI_CODEX_QUESTIONS=1`；没开时它会改走 exec 并把问题写在回执里。",
			"",
			"## 跨 agent 中转（三端闭环）",
			"前端 agent 停下问接口、答案在后端 agent 那里时，三步走：",
			"1. 能自己查到的先用 `codex_answer` 答；",
			'2. 要问别的 agent：`delegate({ resumeRun: "<run-id|name|latest>", task: "只回答下列问题，不要改代码：…" })` —— 它在**原会话**里回答，不重跑任务；',
			"3. 把答案用 `codex_answer` 转回提问的 run。",
			"目标 agent 还在跑时只能 `steer`（单向投递），回答要等它下一次收工；急的话挑一个已完成的相关 run 问。",
			"",
			"## 运行期事实",
			"- 长任务（>2 分钟）一律 `detach: true`，用 `codex_job` 查进度，不要 tail 日志；`/codex jobs` 可看全部。",
			"- 回传：大报告落在 `~/.pi/agent/codex-runs/<run>/report.md`，用 `read` 按行取需要的段，不要让对方重发全文。",
		].join("\n");
	});
}
