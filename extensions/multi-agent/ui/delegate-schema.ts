/**
 * `delegate` 工具的参数 schema 与 profile 提示。
 *
 * 单独成文件：schema 是**给人看的说明书**（每个参数的语义、边界、反例），
 * 与"怎么执行"无关。混在 tools.ts 里会让执行逻辑被一百多行文案挤到看不见，
 * 也会让那个文件超出规模上限。
 */
import { Type } from "typebox";
// 约定：function-calling 的参数 schema 只用 enum/array/object 这些"老"构造。
// Union[Literal] 展开成 anyOf + const、Tuple 展开成数组式 items（Draft-04）——
// 火山 Ark 的 kimi-k3.1-pro 实测对两者都返回 400（no-tools 成功、带 tools 必败）。
import { formatProfileHint, loadAgentsConfig } from "../core/agents-config.js";
import { resolveAgent } from "../core/routing.js";
import { MAX_STEERING_MESSAGES } from "../run/session-loop.js";
import { DEFAULT_TIMEOUT_SEC, MAX_CONTEXT_CHARS, MAX_TASK_CHARS, OUTPUT_CHARS } from "../core/config.js";
import type { DelegationPreflightOptions } from "../core/brief-lint.js";
import type { TaskSpec } from "../core/types.js";

/** 把本机已注册的账户写进工具 schema：Pi 每轮都能看到「这台机器能叫什么」——
 * 否则它只知道 agents.json 存在，派发时又不敢猜 profile 名，结果只会用默认 codex。
 * 家机没有 qoder profile 时这里如实写「无」，也就不会误派。
 * 格式与"多账户要分摊"的提示在 `formatProfileHint`（纯函数，有单测）。 */
export function profileHint(): string {
	try {
		return formatProfileHint(loadAgentsConfig());
	} catch {
		return "";
	}
}
// Shared options let a batch set a default handoff and individual tasks override it.
export const preflightParameters = {
	steer: Type.Optional(
		Type.Array(Type.String(), {
			maxItems: MAX_STEERING_MESSAGES,
			description: `Mid-run corrections delivered at each turn boundary (max ${MAX_STEERING_MESSAGES}, 4 turns): change the goal or add constraints after the agent already started, without cancelling the run.`,
		}),
	),
	handoff: Type.Optional(
		Type.Object(
			{
				from: Type.String(),
				// 用 enum 而不是 Union[Literal]：后者展开成 anyOf + const，部分端点（火山 Ark 实测）不接受。
				kind: Type.Unsafe({ type: "string", enum: ["bug", "contract", "decision", "repro"] }),
				claim: Type.String(),
				impact: Type.Array(Type.String()),
				evidence: Type.Array(
					Type.Object({
						path: Type.String(),
						summary: Type.String(),
						sha256: Type.Optional(Type.String()),
						// 不用 Type.Tuple：它生成 Draft-04 的数组式 items（items: [.., ..]）+ additionalItems，
						// 现代端点（火山 Ark / kimi-k3.1-pro 实测）只接受 items 为单个 schema，
						// 整个 delegate 工具会被判 400 —— 而 handoff 又被 tasks/chain 复用，一处坏三个属性全坏。
						lines: Type.Optional(Type.Array(Type.Integer(), { minItems: 2, maxItems: 2, description: "[起行, 止行]" })),
					}),
				),
				repro: Type.Optional(Type.Array(Type.String())),
				ask: Type.Array(Type.String()),
				doNot: Type.Array(Type.String()),
				confidence: Type.Unsafe({ type: "string", enum: ["verified", "suspected"] }),
			},
			{ description: "Upstream claim and evidence pointers, replacing context. The destination run assigns id and to." },
		),
	),
	inject: Type.Optional(
		Type.Union([
			Type.Literal("auto"),
			Type.Literal("minimal"),
			Type.Literal("review"),
			Type.Literal("code"),
			Type.Object(
				{
					prompt: Type.Optional(Type.Unsafe({ type: "string", enum: ["full", "task", "review"] })),
					system: Type.Optional(Type.Boolean()),
					skills: Type.Optional(Type.Boolean()),
					mcp: Type.Optional(Type.Boolean()),
				},
				{ additionalProperties: false },
			),
		]),
	),
	allowNonGit: Type.Optional(Type.Boolean()),
	/**
	 * 在隔离 worktree 里跑。
	 *
	 * 为什么必须放进 `preflightParameters`：它同时用于顶层与 `tasks[]` 每一项，
	 * 而框架在 execute 前按 schema 裁剪参数——先前只有顶层有这个字段，于是 item 级的
	 * `worktree: true` 被**静默丢弃**，三个"并行写"任务直接在主工作区跑并在宿主提交时判 base-drift（I-084）。
	 * 安全相关的入参不许只在一个分支里存在。
	 */
	worktree: Type.Optional(
		Type.Boolean({ description: "在隔离 git worktree 里跑（≥2 个写任务默认开启），产出 changes.patch 供 /codex merge" }),
	),
	transport: Type.Optional(Type.Unsafe({ type: "string", enum: ["app-server", "sdk-qoder"] })),
	// 续跑：用上次那个 run 的会话标识重新派发（不要从 0 开始）。
	// 与 task/tasks/chain 互斥，由 ui/tools.ts 统一校验。
	resumeRun: Type.Optional(Type.String()),
	skills: Type.Optional(Type.Array(Type.String())),
	mcp: Type.Optional(Type.Array(Type.String())),
	withMcp: Type.Optional(
		Type.Array(Type.String(), {
			description:
				"显式启用的 MCP server 名单（名字必须在 ~/.pi/agent/mcp.json 的 mcpServers 里，未知名字报错）。默认不投递任何 MCP；qoder 真实投递 per-attempt 快照，codex 只审计不投递（回执记 capability.granted）",
		}),
	),
	requiredFlags: Type.Optional(Type.Array(Type.String())),
};
export type DelegateDispatchOptions = DelegationPreflightOptions & Pick<TaskSpec, "inject" | "handoff" | "steer">;
export function preflightOptions(params: DelegateDispatchOptions): DelegateDispatchOptions {
	return Object.fromEntries(
		Object.keys(preflightParameters).flatMap((key) => {
			const value = params[key as keyof DelegateDispatchOptions];
			return value === undefined ? [] : [[key, value]];
		}),
	);
}
/** 本机配置里"不填 agent 时用谁"。配置读不到就按历史默认 codex。 */
function defaultAgentHint(): string {
	try {
		return resolveAgent(undefined, loadAgentsConfig().routing);
	} catch {
		return "codex";
	}
}
export function delegateDefinition() {
	const profiles = profileHint();
	return {
		name: "delegate",
		label: "Delegate to an external agent CLI",
		description: [
			"Delegate a substantial task to a local agent CLI — `codex` (ChatGPT quota) or `qoder` (Qoder subscription credits) — then return a compressed report.",
			// 判据不写在这里：它只存在于 <codex-delegation> section（每轮注入、可随时改文案），
			// 同一句话写两处会随版本漂移成两套说法。description 只回答「是什么、多贵、有几种模式」。
			"Cost: 1 Pi request plus a ~17k-token codex prefix, plus minutes of latency (hours for detach).",
			"Modes: `task` (single), `tasks` (parallel, write tasks auto-serialized), `chain` (sequential, same codex thread, `{previous}` placeholder), `resume` (continue a named thread), `detach` (background job, wakes Pi when done).",
		].join(" "),
		promptSnippet: "Delegate heavy/parallel/long work to codex and get a compressed report back",
		promptGuidelines: [
			// Pi 把 promptGuidelines 平铺进 <rules>，不分组；每条必须点名工具，
			// 否则模型分不清 “Delegate when…” 指的是哪个工具。
			// 这里只留参数用法；何时派、验证、resume 全在 <codex-delegation>，不重复。
			"When calling delegate, pass the files and what you already found in `files`/`context` so codex does not re-explore the repo (its prefix is expensive).",
			"delegate 的 `creates` 必须列出任务里要求新建的每一个文件：brief §3 的「允许新建」直接取自它，漏了会导致 §1 目标与 §3 白名单冲突，外部 agent 会按规矩停工（已发生过两次）。",
		],
		parameters: Type.Object({
			...preflightParameters,
			role: Type.Optional(
				Type.String({
					description:
						"以哪个角色执行：worker（改代码并跑验证）/ reviewer（只读评审）/ recon（只读侦察）/ qa-browser（浏览器里验收）。浏览器型任务不填会自动用 qa-browser；还可用 ~/.pi/agent/roles/<name>.md 自定义。",
				}),
			),
			detail: Type.Optional(Type.Unsafe({ type: "string", enum: ["brief", "full"], description: "Receipt detail (default brief)" })),
			task: Type.Optional(
				Type.String({
					description: `Single task to delegate (the goal, not the method). Hard limit ${MAX_TASK_CHARS} chars: put background into \`files\` pointers and checks into \`acceptance\`; long prose stays in Pi's history and dilutes later turns.`,
				}),
			),
			acceptance: Type.Optional(
				Type.Array(Type.String(), { description: "How the result will be verified (commands / expected diff)" }),
			),
			constraints: Type.Optional(Type.Array(Type.String(), { description: "Extra rules for codex (e.g. do not touch migrations)" })),
			context: Type.Optional(
				Type.String({
					description: `What you already discovered: conclusions + \`path:line\` pointers, not pasted file contents (hard limit ${MAX_CONTEXT_CHARS} chars). The brief is codex's only context; dumping raw output wastes its input and goes stale.`,
				}),
			),
			files: Type.Optional(
				Type.Array(Type.String(), {
					description:
						"Paths to excerpt into the brief, optionally with ranges like src/a.ts:120-180. Relative paths resolve against `cwd` (per-step cwd wins); absolute paths outside the repo (e.g. /tmp/brief.md) work too — that is the way to attach an oversized spec",
				}),
			),
			creates: Type.Optional(
				Type.Array(Type.String(), {
					description: "要新建的文件（进 brief §3 白名单）。§1 要求新建 X 而不传这个，外部 agent 会因 §1/§3 冲突直接停下",
				}),
			),
			tasks: Type.Optional(
				Type.Array(
					Type.Object({
						...preflightParameters,
						id: Type.Optional(Type.String()),
						needs: Type.Optional(Type.Array(Type.String())),
						name: Type.Optional(Type.String()),
						task: Type.String(),
						cwd: Type.Optional(Type.String({ description: "这一步的工作目录（不填用顶层 cwd）" })),
						sandbox: Type.Optional(Type.String()),
						planOnly: Type.Optional(Type.Boolean()),
						files: Type.Optional(Type.Array(Type.String())),
						roots: Type.Optional(
							Type.Array(Type.String(), {
								description:
									"额外的合法写入根（绝对路径）。多端/多包开发时，agent 自己的仓库或 worktree 与主 agent 不同，需在此声明；不声明则仓库根之外一律判逃逸",
							}),
						),
						creates: Type.Optional(Type.Array(Type.String())),
						verify: Type.Optional(Type.String()),
					}),
					{
						description:
							"Parallel tasks; optional id/needs run through the shared scheduler with validation always on. P0 dependencies require all tasks sandbox=read.",
					},
				),
			),
			chain: Type.Optional(
				Type.Array(
					Type.Object({
						...preflightParameters,
						name: Type.Optional(Type.String()),
						task: Type.String(),
						// 多步链里每步要改的文件往往不同；不能逐步声明时只能把顶层列表铺给每一步，
						// 而“代码步骤必须同步 DEVLOG”这类项目规则就无处表达（实测 5 步里 3 步 blocked）。
						cwd: Type.Optional(Type.String({ description: "这一步的工作目录（不填用顶层 cwd）" })),
						files: Type.Optional(Type.Array(Type.String(), { description: "这一步的重点文件（不填用顶层 files）" })),
						creates: Type.Optional(Type.Array(Type.String(), { description: "这一步计划新建的文件（不填用顶层 creates）" })),
						acceptance: Type.Optional(Type.Array(Type.String(), { description: "这一步的验收标准（不填用顶层 acceptance）" })),
						context: Type.Optional(Type.String({ description: "这一步已知结论（不填用顶层 context）" })),
						verify: Type.Optional(Type.String({ description: "这一步的验证命令（不填用顶层 verify）" })),
						sandbox: Type.Optional(Type.String()),
						planOnly: Type.Optional(Type.Boolean()),
						plan: Type.Optional(Type.Boolean({ description: "这一步只出计划、不改文件（sandbox 自动降为 read）" })),
					}),
					{
						description: "Sequential steps on ONE codex thread; use {previous} to inject the prior report",
					},
				),
			),
			planFirst: Type.Optional(
				Type.Boolean({
					description:
						"chain 专用：自动在前面插一步只读计划，并把计划注入第一步实现（缺 {previous} 时自动补）。先计划后实现，比一次派实现省钱",
				}),
			),
			name: Type.Optional(Type.String({ description: "Thread name for the registry (enables later `resume`)" })),
			resume: Type.Optional(Type.String({ description: "Thread name or thread_id to continue" })),
			cwd: Type.Optional(Type.String({ description: "Working directory (defaults to the session cwd)" })),
			// 默认值取自本机配置（routing.prefer），写进 description：模型每轮看到的都是
			// "这台机器不填就是谁"，而不是固定的 codex。省得它为了"稳妥"每次显式补上 codex。
			agent: Type.Optional(
				Type.String({
					description: `codex | qoder — 用哪个由任务和本机配置决定。不填时默认 ${defaultAgentHint()}（来自 agents.json 的 routing.prefer）；选路事实见 system prompt 的「用哪个 agent / 哪个账户」`,
				}),
			),
			binPath: Type.Optional(
				Type.String({ description: "显式指定 CLI 路径（不确定在哪时先 bash 探测，再传进来；也可用 /agent bin 存成默认）" }),
			),
			profile: Type.Optional(Type.String({ description: `用哪个已注册的实例/账户；不填用该 agent 的默认 profile。${profiles}` })),
			sandbox: Type.Optional(Type.String({ description: "read | workspace (default) | full (needs force)" })),
			verify: Type.Optional(
				Type.String({ description: '合并前必须通过的验证命令（如 "npm test"）；/codex merge 会先在 worktree 里跑它，绿灯才合并' }),
			),
			worktree: Type.Optional(
				Type.Boolean({ description: "在隔离 git worktree 里跑（≥2 个写任务默认开启），产出 changes.patch 供 /codex merge" }),
			),
			model: Type.Optional(Type.String({ description: "codex model override (default: ~/.codex/config.toml)" })),
			effort: Type.Optional(Type.String({ description: "reasoning effort override (default high)" })),
			timeoutSec: Type.Optional(Type.Number({ description: `per-task timeout in seconds (default ${DEFAULT_TIMEOUT_SEC})` })),
			detach: Type.Optional(
				Type.Boolean({
					description:
						"默认后台（true）：先返回 job id，完成时主动唤醒 Pi（wakeOn 默认 done，+1 请求）。只有'一次只读小查询、要立刻看到结果'才传 false 走前台阻塞。",
				}),
			),
			wakeOn: Type.Optional(
				Type.String({
					description:
						"detach 完成后何时唤醒 Pi：done（默认，总是唤醒；+1 请求，但换来'派完就能继续聊'）| fail（只在失败时唤醒；成功只留档，0 额外请求）| never",
				}),
			),
			structured: Type.Optional(
				Type.Boolean({ description: "要求结构化最终答复（默认 true：codex 用 --output-schema 强约束，回传走 JSON 契约）" }),
			),
			plan: Type.Optional(
				Type.Boolean({
					description:
						"只出可执行计划、不改文件（sandbox 自动降为 read）。两阶段：先 plan 拿文件级步骤与风险，再用 resume:<name> 让它照着实现——省掉“没证据就改代码”的返工",
				}),
			),
			force: Type.Optional(Type.Boolean({ description: "Bypass the small-task guard and the per-session delegation cap" })),
			inlineBriefing: Type.Optional(
				Type.Boolean({ description: "Send the brief inline instead of a file path (default: inline when tiny)" }),
			),
			maxOutputChars: Type.Optional(
				Type.Number({
					description: `Full report budget in characters (default ${OUTPUT_CHARS}); implies full when detail is omitted`,
				}),
			),
		}),
	};
}
