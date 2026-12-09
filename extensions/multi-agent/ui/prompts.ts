import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";

export function registerPrompts(pi: ExtensionAPI, _state: ExtensionState) {
	pi.on("before_agent_start", async (event) => {
		// Pi 会按 section 名自动加 XML 包裹，这里不要再手写一层（实测会变成双层嵌套）。
		// 判据只写这一处：全局 AGENTS.md 不再重复派单规则，避免两套说法互相稀释。
		event.systemPromptOptions.sections["codex-delegation"] = [
			"你有一个 `delegate` 工具，把可并行的重活外包给本机 agent CLI：`agent:\"codex\"` 或 `agent:\"qoder\"`；账户用 `profile` 选（见 /agent profile）。",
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
			"## 运行期事实",
			"- 并行上限：Pi 原生 subagent 是 8 个排队 / 4 个并行；超出直接报错，不会排队。",
			"- 长任务（>2 分钟）一律 `detach: true`，用 `codex_job` 查进度，不要 tail 日志；`/codex jobs` 可看全部。",
			"- 卡死判据：看 `heartbeat.json` 的 `phase`——`finalizing`（写最终 JSON）长时间静默是正常的，别当成卡死。",
			"- 回传：大报告落在 `~/.pi/agent/codex-runs/<run>/report.md`，用 `read` 按行取需要的段，不要让对方重发全文。",
		].join("\n");
	});
}
