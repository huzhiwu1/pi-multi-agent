import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ExtensionState } from "../core/types.js";
import { renderCapabilityFacts } from "./capability-facts.js";
import { loadAgentsConfig } from "../core/agents-config.js";

export function registerPrompts(pi: ExtensionAPI, _state: ExtensionState) {
	pi.on("before_agent_start", async (event) => {
		// 用户配置的选路策略（agents.json 的 routing）：这是**用户设定**，不是本扩展的推荐，
		// 所以原样转述并标明出处——模型照它执行即可，不必每轮猜"该不该多用另一个账户"。
		const config = loadAgentsConfig();
		const routing = config.routing;
		const discussOn = config.discuss?.enabled === true;
		const routingRule = routing
			? [
					"- 本机配置（用户在 agents.json 里设的，不是本扩展的推荐）：",
					[
						// 写成"优先 / 默认"，不写成"未指定时"：已经在跑的会话里工具 schema 是会话开始时冻结的，
						// 旧处理器不会读这个配置，所以它必须能独立驱动模型显式传 agent。
						routing.prefer
							? `优先用 ${routing.prefer}${routing.enforce ? `（enforce：显式指定其它 agent 会被改写成 ${routing.prefer}，除非传 force:true）` : ""}`
							: "",
						routing.rotate?.length ? `未指定 profile 时在 ${routing.rotate.join(" / ")} 中挑最近用得最少的账户` : "",
						routing.note ? `备注：${routing.note}` : "",
					]
						.filter(Boolean)
						.join("；"),
					"这是用户为了用完订阅额度设的策略，按它执行；确实需要另一个 agent 才做得好时可以例外，但要在回执里说明原因。",
				]
			: [];
		// Pi 会按 section 名自动加 XML 包裹，这里不要再手写一层（实测会变成双层嵌套）。
		// 判据只写这一处：全局 AGENTS.md 不再重复派单规则，避免两套说法互相稀释。
		event.systemPromptOptions.sections["codex-delegation"] = buildDelegationSection({
			capabilityFacts: renderCapabilityFacts(),
			routingRule,
			discussOn,
		});
	});
}

/**
 * `codex-delegation` 注入段的唯一出处。
 *
 * 为什么抽成纯函数（2026-12-14）：这段文字是 Pi 的"能力地图"，但它是**运行时拼接**的，
 * 没有任何机器闸门盯着——于是 `needs`(DAG) / `codex_plan` / `withMcp` / `submit_report`
 * 这四个已上线的能力，注入里一个都没提（grep 计数为 0），Pi 自然不知道该用。
 * 抽出来之后可以对着它写用例：**新增能力必须同时改这里，否则测试红**。
 */
export function buildDelegationSection(options: {
	/** `renderCapabilityFacts()` 的输出：本机账户与模型事实（每轮新鲜）。 */
	capabilityFacts: string[];
	/** 用户配置的选路策略（agents.json.routing）；没配就是空数组。 */
	routingRule: string[];
	discussOn: boolean;
}): string {
	const { capabilityFacts, routingRule, discussOn } = options;
	return [
		'你有一个 `delegate` 工具，把可并行的重活外包给本机 agent CLI：`agent:"codex"` 或 `agent:"qoder"`；账户用 `profile` 选（见 /agent profile）。',
		"",
		"## 什么时候派（命中任意一条就派，不要凭感觉）",
		"- 要改 **≥3 个文件**，或改完还得跑 **≥2 轮**测试/构建才能收敛；",
		"- 有 **≥2 个互不相干**的子任务，能同时做（或分给不同账户/模型）；",
		"- 需要通读 **>2000 行** 才能回答（整模块审计、跨仓库追一条链路）；",
		"- 需要一个**独立视角**（第二评审者、对照实现、独立复现）。",
		"",
		...capabilityFacts,
		"",
		"## 能力地图（这些能力不会自己出现：要么用它，要么它就白做了）",
		'- **DAG（依赖编排）**：`tasks[]` 里给每项一个 `id`，用 `needs: ["<id>"]` 声明依赖——**有跨任务依赖时用它**，不要拆成两批先后派；依赖链上被阻塞的任务必须 `sandbox: "read"`（并行写会互踩，这是 P0 前提）。',
		'- **两阶段（最省钱的一条）**：不确定改法时先 `planOnly: true` 派一次只读计划，人/你用 `codex_plan({action:"inspect"|"approve"|"reject"})` 放行后再实现；比直接派实现便宜，错也错在计划阶段。',
		"- **`withMcp`**：显式给 qoder 挂 MCP server（名字必须在 `~/.pi/agent/mcp.json`）；**codex 只审计不投递**，别指望它真用上。",
		"- **`submit_report`**：qoder 的结构化报告工具（我们挂的 MCP），字段强约束 `status/summary/report/…`；读结论以 `report.md` 与回执 `integrity` 为准，别只看散文。",
		'- **白板 `pi_message`**：外部 agent 之间直连（`to: "lead"` 广播 / `to: "task-<id>"` 单发），**你自己没有这个工具**——要它转达就 resume 那个 run。',
		"",
		"## 用哪个 agent / 哪个账户",
		"本机可选的外部 agent、每个账户的模型、思考强度（effort）与上下文窗口，由工具 schema 的「本机已注册」逐个列出——以那份清单为准，这一节不写死任何模型名。",
		"- `agent` 选 CLI；`profile` 选账户/模型实例。不写 `profile` = 该 agent 的默认账户；同一 agent 的多个账户各自独立额度与限流。",
		"- 用哪个、要不要并行时分给不同账户，按当前任务需要自己判断；这一节不含推荐。",
		"- 用户点名了模型/账户就照用，不要自行替换。",
		"- **角色就是它的上下文**：外部 agent 看不到我们的对话历史，也不具备自行补齐背景的能力。",
		"  所以派发时把「它是谁、为什么做、边界在哪」写进 `role` + `context`（`worker` / `reviewer` / `recon` / `qa-browser`，或 `~/.pi/agent/roles/*.md` 自定义）。",
		"  浏览器验收型任务不填 `role` 会自动用 `qa-browser`；只读沙箱下不会自动换（点不了东西，先改沙箱）。",
		"- 失败即换：同一条传输或同一个账户连续失败 2 次就换另一个，并在回执里说明原因，不要在同一 profile 上连试。",
		...routingRule,
		"",
		"## 主动提议（不用等用户开口）",
		"用户没提「用多 agent」不代表不想用。任务一旦跨过上面的判据（多文件/多仓库/多端同时改、要跑好几轮验证、明显超过 2 分钟），**先给一句话**再动手：",
		"- 「这活适合派给 `<agent>`（默认 `<profile>`），要我派吗？」——一句话即可，不要长篇解释；用户点头就派，明确说「自己做」就自己做。",
		"- 反过来：用户已经说了「自己做/别派」，就不要再提议；同一个任务不要反复提议。",
		"",
		"## 多 agent 讨论（discuss）——决策型问题才用",
		`本机状态：${discussOn ? "已开启" : "**未开启**（要 `agents.json` 的 discuss.enabled=true 才可用；未开时 discuss 会直接拒绝）"}`,
		"什么时候用：问题是**决策型**（必须选 A/B、有硬判据、一个模型可能想漏），而不是实现类任务。",
		"用法：`discuss({ problem, options, criteria, must_answer, participants:[{profile,lens}], evidence:[{id,ref}], rounds })`",
		"- participants 至少 2 方且**两两模型不同**（同模型是自问自答）；默认 2 方、上限 4；lens 也要不同",
		"- rounds 默认 2、上限 3；成本 = 参与方数 × 轮数 次派发（2×2=4），通常 1.5~2.5 分钟",
		"- evidence 是事实包：立场与裁决都只能用这里的 `id` 引用，**不许引新事实**",
		"拿到返回后：它给的是 L1 纪要（极简，不是全文转录），你必须调 `discuss_decide({ run_id, decision, rationale, disagreements, flip_conditions })` 落盘——**裁判是主 agent，讨论不会自己结案**。",
		"不裁决的后果：讨论停在 `awaiting-decision`，footer 显示 `⚖N 待 Pi 裁决`，超时后由规则聚合接管（decidedBy=rule-based）。**这个裁决是你的活**：不再登记成「待你回答」的问题，也不许把 agent 的选项原样甩给用户（2026-12-13 用户裁决：他被问过「编排状态真相层用哪种」，上下文不足答不了）。",
		"完整转录只在磁盘（`<run>/discussion/r<n>.jsonl`），不要读它进上下文——需要细节时用 `read` 取指定行。",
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
		"- **改方向（跑着的时候）**：用 `codex_steer({ run, message })`——直接给正在跑的会话追一句，不中断、不重跑；",
		"  `delegate({ steer: [...] })` 只在**派发时**预填（≤8 条/4 轮），对已经在跑的没用；",
		"  两条传输（codex→app-server、qoder→sdk-qoder）都能插话；exec 通道已删除，不要再按它设计；",
		"- **停**：`codex_cancel({ job })`（工具，你自己就能停）或 `/codex jobs cancel <job-id|latest>`（人敲）；只对后台任务有效；",
		"- **续**：`/codex resume <run-id|latest>`（或 `resumeRun` 参数），从断点接着跑，不从头开始；",
		"- **限**：`/codex budget N`（本会话派发上限）、`/agent parallel N`（并发数）；后台作业**排队不按墙钟超时**（它本来就异步，排队久了会等而不是被杀）；",
		"- **幂等**：`codex_steer` / 消息投递可带 `requestId`——同一 requestId 只投递一次，重复调用返回 deduped，不会重复注入；",
		"- **跨会话**：别的 Pi 会话正在同一仓库写时，你的写任务会自动开 worktree（在场标记，不需要你配置或判断）；",
		"- **合**：`codex_merge({ run })`（worktree 产物合并，过状态/验证两道门；工具默认不开 force）；人也能用 `/codex merge`。",
		"",
		"## 外部 agent 停下来问：默认自己答，并立刻续跑",
		"**能自己答的一律自己答**：只读核对（`git show`/`git diff`/读日志/查文件）、解释实现、确认边界——这些是你的活，",
		"用 `codex_answer` 直接答并续跑；**不要把这类问题推给用户**让他当传话筒（实测被抱怨过）。",
		"**外部 agent 的问题不许直接推给用户**（2026-12-13 用户裁决：他被问过「编排状态真相层用哪种」，上下文不足答不了）。只有「产品取舍 / 外部凭据 / 删数据 / 发布上线」这类才用 `ask_user` 问人，而且**必须你自己重写**：一段背景（为什么现在要定、两条路的代价）+ 具体选项，不要转发 agent 的原话。",
		"收到 `awaiting` 不要放着、也不要转给用户：**先自己回答**（brief 是你写的、仓库你读过，多数疑问你就能定），然后用 `codex_answer` 把答复送回同一会话——它会带着完整上下文继续，不重跑、不丢进度。",
		"- 只有「产品取舍 / 外部凭据 / 删数据」这类才用 `ask_user` 问人；问完照样用 `codex_answer` 转回。",
		"- 若它卡在**权限/范围**（写仓库外、需要网络、只读沙箱做不了）：在续跑时放开对应的 `roots` / `sandbox`，别让它反复试。",
		"- 它说「缺少什么」时先判断真假：问的是 brief 里已经写过的，说明是**你没写清**——补一句再续跑，而不是重派。",
		"",
		"## 它会反过来问你",
		"- 遇到必须人决定的岔路（改协议/删数据/产品取舍）它会停下，不猜也不空等：状态 `awaiting`，报告里是 `blocker` + `nextStep`；",
		"- **分层回答**：先自己查代码/文档/回执，**能定的就直接用 `codex_answer` 答**；确实定不了（产品取舍/外部约束/凭据）才用 `ask_user` 问用户，拿到答复再用 `codex_answer` 转回；",
		"- `ask_user` 会弹出选择/输入并等到用户作答；它返回「用户没有回答」时**不要**把这条当答案转给外部 agent；",
		"- 提问通道不阻塞：`/codex answer` 与 `alt+a` 是**人主动**查看历史提问的入口（agent 提问仍在 `/codex messages` 里可查），可以一直搁置，Pi 继续做别的活；不再有「待你回答」的催促；",
		"- 两种答复都 **resume 同一会话**，不重跑已做的工作；",
		"- 看有哪些待答：`/codex answer`（无参数列出）或 `codex_job` 里的 `awaiting` 行；",
		"- 提问通道**恒开**（不再有开关）：agent 的 blocked/提问会落成待答项，`awaiting` 是独立终态，不等同失败。",
		"",
		"## 答不上来时（三级策略）",
		"外部 agent 的问题按代价从低到高处理，**别一上来就转给用户**：",
		"1. **自己查**：一份 grep/read 能定的，直接 `codex_answer`；",
		"2. **派侦察兵**：需要跨模块确认或实测才能答的，新起一个只读 agent 去查：",
		'   `delegate({ agent: "codex", sandbox: "read", task: "只回答：<问题>。不要改代码；结论写成一段话。" })`',
		"   拿到结论后 `codex_answer` 转回；要沿用它的上下文时再带 `resumeRun` 追问；",
		"3. **问用户**：只有产品取舍、外部约束、凭据这类查不到也不该替人决定的，才用 `ask_user`。",
		"侦察兵只在值得时派：一次 grep 能答的问题起一个 agent，等于用一次模型调用换一次搜索。",
		"",
		"## 跨 agent 通信：白板优先，你只在「要一个决定」时介入",
		'- agent 之间有**直连白板**：它们用 `pi_message({ type: "discovery"/"info", to: "lead" })` 广播给本会话里其它在跑的 run，`to: "task-<id>"` 只给那一个；扩展把消息直接推进对方的 `messages/` 并在下一轮边界 steer 进去——**不经过你**。三端开发里"接口返回什么、改哪个文件"这类问题由它们自己问自己答。',
		"- 白板的边界（说清，否则你会误判）：只广播本 Pi 会话内**活着的** run；有年龄闸（消息必须晚于目标 run 起点，防止昨天的结论串味）；跨 Pi 会话不共享；已收工的 run 从磁盘队列读，要它回应得 resume。",
		"- 你要介入的只有两类：① `question`/`blocker` = **要一个决定** → `codex_answer`（能自己定的就自己定）/ `ask_user`（产品取舍、凭据、删数据）；② 派发与合并（`delegate` / `codex_merge`）。",
		"- 不要做的事：替 agent 复述对方的话（白板已直达）、把 discovery 当提问去答、为了'帮它转达'再派一个 agent。",
		"",
		"## 只有当后端有现成会话、而提问方不知道它在哪时（手动搭桥）",
		'1. `delegate({ resumeRun: "<run-id|name|latest>", task: "只回答下列问题，不要改代码：…" })`，它在原会话里回答、不重跑任务；',
		"2. 没有现成 run → 派一个只读侦察兵；",
		"3. 把答案用 `codex_answer` 转回提问的 run（目标还在跑时只能 `steer`，单向投递）。",
		"",

		"## 等待：不要 sleep 轮询，交回控制权等唤醒",
		"- 派发**一律后台**：工具立刻返回 job id，完成时扩展会主动投递一条消息并唤醒本会话（空闲时开新一轮，忙时排队）。",
		"- **绝对不要 `bash sleep` / 轮询等它**（实测有人写了 `sleep 280` 被超时打断，白烧 3 分 50 秒 + 49 credits）：",
		"  派发后**直接结束这一轮**。完成时扩展会主动唤醒你（`wakeOn=done` 默认就是这样），你什么都不用做。",
		"  只有「用户正等你汇报」这种确实需要立刻知道的情况，才调一次 `codex_job` 看进度——看完也照样结束这一轮。",
		"- **小任务不要派**：`bash`/`read`/`edit` 能一次做完的事自己做——派一个外部 agent 的固定成本（brief + ~17k 前缀）远高于直接做。",
		"- 想在等待期间干别的：正是 detach 的用途；只有确实需要「现在就确认一眼」时才用一次 `codex_job`（不要连续查）。",
		"",
		"## 运行期事实",
		'- 长任务（>2 分钟）一律 `detach: true` + `wakeOn: "done"`：完成会主动唤醒，不需要轮询；`/codex jobs` 可随时看列表。',
		"- 回传：大报告落在 `~/.pi/agent/codex-runs/<run>/report.md`，用 `read` 按行取需要的段，不要让对方重发全文。",
	].join("\n");
}
