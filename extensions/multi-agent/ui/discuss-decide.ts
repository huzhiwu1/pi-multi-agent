/**
 * 讨论的两个工具入口：`discuss`（发起或续跑一场讨论）与 `discuss_decide`（主 agent 落盘裁决）。
 *
 * 为什么是工具而不是斜杠命令：发起讨论与落盘裁决是主 agent 在一次会话里连着做的两步
 * （SPEC-DISCUSS §5.0：裁判就是主 agent），中间不该插一次人工输入。
 * 默认关：`agents.json` 的 `discuss.enabled` 不是 true 时，`discuss` 直接拒绝并写明怎么开启，
 * 所以没配置的机器不会有任何讨论派发。
 * 分层：这里只做"参数 → 入口校验 → 调用 run/discussion.ts"，收敛与裁决的判据都不在这里实现。
 */
import { Type } from "typebox";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAgentsConfig, pickProfile, type CheckedAgentsConfig } from "../core/agents-config.js";
import { AGENTS_FILE } from "../core/config.js";
import {
	DEFAULT_DECIDE_DEADLINE_SEC,
	LIMITS,
	projectDecision,
	validateParticipants,
	type DiscussAgenda,
	type EvidenceRef,
	type Lens,
	type Participant,
} from "../core/discussion.js";
import type { ExtensionState } from "../core/types.js";
import type { createOrchestrator } from "../run/orchestrator.js";
import { startDetachedDiscussion } from "../run/discussion-job.js";
import { parsePositionReport } from "../run/position-report.js";
import {
	buildPositionPrompt,
	decideDiscussion,
	resumeDiscussion,
	runDiscussion,
	type DiscussionDispatch,
	type DiscussionRun,
} from "../run/discussion.js";
import { discussionDir } from "../store/discussion-files.js";

/** 没指定 lens 时按参与顺序分配的视角；四种视角各说一遍，比两方用同一视角有用。 */
const DEFAULT_LENSES: Lens[] = ["implementer", "reviewer", "risk", "user-advocate"];

export interface DiscussEntryRequest {
	problem: string;
	options: string[];
	criteria: string[];
	mustAnswer: string[];
	participants: { profile: string; lens?: Lens }[];
	evidence: EvidenceRef[];
	rounds?: number;
}

export interface DiscussEntry {
	agenda: DiscussAgenda;
	participants: Participant[];
	evidence: EvidenceRef[];
	limits: { maxRounds: number; decideDeadlineSec: number };
}

/** 入口校验的结果：用 ok 区分成败，调用方不必靠"有没有 error 字段"来猜。 */
export type DiscussEntryResolution = ({ ok: true } & DiscussEntry) | { ok: false; error: string };

/** 讨论开关没打开时的拒绝文案；返回 undefined 表示已开启。 */
export function requireDiscussEnabled(config: CheckedAgentsConfig): string | undefined {
	if (config.discuss?.enabled === true) return undefined;
	// 拒绝时必须写清怎么开：否则主 agent 只会报告"讨论不可用"，用户不知道差哪一步配置。
	return `讨论功能默认关闭，没有发起任何派发。要开启：在 ${AGENTS_FILE} 里加 {"discuss":{"enabled":true}} 后重试（不需要重启）。`;
}

/** 把工具参数变成一次可执行的讨论：profile → 模型、参与方上限、两两模型不同。不通过就给出人话原因。 */
export function resolveDiscussEntry(request: DiscussEntryRequest, config: CheckedAgentsConfig): DiscussEntryResolution {
	const participants: Participant[] = [];
	for (const [index, entry] of request.participants.entries()) {
		const picked = pickProfile(entry.profile, config);
		if (picked.error) return { ok: false, error: `参与方 ${entry.profile} 不可用：${picked.error}` };
		// 没写 model 的 profile 用的是 CLI 自己的默认模型，无法证明两两不同；模型不同是讨论的硬前提，所以要求显式配置。
		if (!picked.profile.model)
			return {
				ok: false,
				error: `参与方 ${entry.profile} 没有配置 model，无法确认它与其他方模型不同。先用 /agent model 给它指定模型。`,
			};
		participants.push({
			profile: picked.name,
			model: picked.profile.model,
			lens: entry.lens ?? DEFAULT_LENSES[index % DEFAULT_LENSES.length],
		});
	}
	const maxParticipants = config.discuss?.maxParticipants ?? LIMITS.participants.max;
	const checked = validateParticipants(participants, maxParticipants);
	if (!checked.ok) return { ok: false, error: `${checked.error} 本机已配置模型的 profile：${listConfiguredModels(config)}。` };
	return {
		ok: true,
		agenda: { problem: request.problem, options: request.options, criteria: request.criteria, mustAnswer: request.mustAnswer },
		participants,
		evidence: request.evidence,
		limits: {
			maxRounds: request.rounds ?? config.discuss?.rounds ?? LIMITS.rounds.default,
			decideDeadlineSec: config.discuss?.decideDeadlineSec ?? DEFAULT_DECIDE_DEADLINE_SEC,
		},
	};
}

function listConfiguredModels(config: CheckedAgentsConfig): string {
	const rows = Object.entries(config.profiles ?? {})
		.filter(([, profile]) => profile.model)
		.map(([name, profile]) => `${name}=${profile.model}`);
	return rows.length ? rows.join("、") : "（没有 profile 写了 model）";
}

/** 生产环境的派发：把一次"要立场"变成一次只读委托，再从报告文本里解析出立场 JSON。 */
function dispatchPosition(
	runBatch: ReturnType<typeof createOrchestrator>["runBatch"],
	config: CheckedAgentsConfig,
	baseCwd: string,
	signal?: AbortSignal,
): DiscussionDispatch {
	return async (request) => {
		const agent = pickProfile(request.participant.profile, config).profile.agent;
		const [result] = await runBatch({
			task: {
				task: buildPositionPrompt(request),
				name: `discuss-r${request.round}-${request.participant.profile}`,
				agent,
				profile: request.participant.profile,
				model: request.participant.model,
				sandbox: "read",
				// 立场 JSON 必须覆盖通用报告契约：两者同时在场时模型只会照抄后者
				// （实测两个参与方都按 `{status,summary,report,…}` 回答，立场解析必然失败）。
				respondWith:
					'只输出一个 JSON 对象，不要代码块、不要任何解释：\n{"claim":"某个可选项的原文，或 reject-all","evidence":["e1"],"risks":["一句话风险"],"verdict":"agree|disagree|uncertain","confidence":0.0,"answered":[{"qid":"q1","answer":"…"}]}\nclaim 必须是 options 里的一项原文；evidence 只能引用下面列出的证据编号；answered 必须覆盖全部 must_answer。',
				structured: false,
			},
			baseCwd,
			signal,
		});
		// 立场能解析出来就行：派发被判 failed 不等于没答案。
		// 实测（2026-12-13）：read 沙箱参与方因并发写者的 changed-files 误判被标 failed，
		// 而它的 lastMessage 里有一份完整合法的立场——旧实现直接把答案丢掉，讨论降为 no-decision。
		const position = parsePositionReport(result?.lastMessage ?? "");
		if (position.status === undefined) return position;
		if (result?.status !== "completed")
			throw new Error(`派发没有完成（${result?.status ?? "没有结果"}）：${(result?.lastMessage ?? "").slice(0, 300)}`);
		return position;
	};
}

/**
 * 进入待裁决就登记一条 Question：重启后它还在待答列表里，用户可以用 ctrl+q / /codex answer 作答，
 * 作答会直接写决策卡（decidedBy=user），不必等主 agent 回来。
 */
async function registerDecisionQuestion(state: ExtensionState, run: DiscussionRun): Promise<void> {
	if (run.manifest.state !== "awaiting-decision" || !state.questions?.askDecision) return;
	try {
		await state.questions.askDecision({
			runId: run.runId,
			question: run.manifest.agenda.problem,
			options: run.manifest.agenda.options,
			discussionDir: run.dir,
			context: run.digest ?? "",
		});
	} catch {
		/* 登记失败不影响讨论本身：主 agent 仍可用 discuss_decide 裁决 */
	}
}

/** 工具返回给主 agent 的文字：待裁决时给 L1 纪要 + 判据 + 证据清单 + 裁决入口，绝不给完整转录。 */
/**
 * 本机没开提问通道时，待裁决**无法**进 ctrl+q 列表——必须说出来。
 * 实测：`PI_CODEX_QUESTIONS` 未设置时 questions 通道整体为 undefined，
 * 讨论会静静地停在 awaiting-decision，用户以为"点了没反应"。
 */
function decisionChannelNotice(state: ExtensionState): string {
	if (state.questions) return "";
	return "⚠ 本机未开启提问通道（PI_CODEX_QUESTIONS=1），这条待裁决不会出现在 ctrl+q 列表里：请直接调 discuss_decide 裁决，或等超时由规则聚合接管。";
}

function renderDiscussionRun(run: DiscussionRun, state: ExtensionState): string {
	const head = `讨论 ${run.runId}（${run.dir}）`;
	if (run.decision) return [head, `状态：${run.manifest.state}`, projectDecision(run.decision)].join("\n");
	if (run.aborted)
		return `${head} 在第 ${run.manifest.round} 轮被中断，已到货的立场都已落盘。续跑：discuss({ resume_run_id: "${run.runId}" })，已完成的立场不会重新派发。`;
	if (run.manifest.state === "blocked")
		return `${head} 状态 blocked：${run.manifest.blockedReason ?? "讨论无法继续"}。立场已不可信，这场讨论不产出决策卡；要继续请重开一场。`;
	const evidence = run.manifest.factPack.evidence.map((entry) => `${entry.id}=${entry.ref}`).join("、");
	return [
		head,
		"状态 awaiting-decision：讨论已结束，等你裁决。",
		run.digest ?? "",
		`判据：${run.manifest.agenda.criteria.join("；")}`,
		`证据清单：${evidence}`,
		`下一步：调用 discuss_decide({ run_id: "${run.runId}", decision, rationale: [{ text, evidence_id }], disagreements: [{ agent_id, point, needs_human }], flip_conditions }) 落盘裁决。超过 ${run.manifest.limits.decideDeadlineSec} 秒未裁决，将由规则聚合接任。`,
		decisionChannelNotice(state),
	].join("\n");
}

export function registerDiscussTools(
	pi: ExtensionAPI,
	state: ExtensionState,
	runBatch: ReturnType<typeof createOrchestrator>["runBatch"],
): void {
	pi.registerTool({
		name: "discuss",
		label: "Run a multi-agent discussion",
		description:
			"Ask several agents with different models for structured positions on one decision, in parallel rounds. Off by default: needs agents.json discuss.enabled=true. Starts in the background, returns its runId immediately, and sends the digest when ready for discuss_decide.",
		promptSnippet: "Use discuss to collect independent positions on a decision, then discuss_decide to record it",
		parameters: Type.Object({
			problem: Type.Optional(Type.String({ description: "要决定的问题（必须能写成「是否采纳某个可选项」）" })),
			options: Type.Optional(Type.Array(Type.String(), { minItems: 2, description: "可选项原文" })),
			criteria: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "判断可选项的硬判据" })),
			must_answer: Type.Optional(Type.Array(Type.String(), { minItems: 1, description: "每个参与方都必须回答的问题" })),
			participants: Type.Optional(
				Type.Array(
					Type.Object({
						profile: Type.String({ description: "agents.json 里的 profile 名，必须配置了 model" }),
						lens: Type.Optional(Type.Unsafe({ type: "string", enum: ["implementer", "reviewer", "risk", "user-advocate"] })),
					}),
					{ minItems: LIMITS.participants.min },
				),
			),
			evidence: Type.Optional(
				Type.Array(
					Type.Object({
						id: Type.String({ description: "证据编号，立场与裁决都只能引用它" }),
						ref: Type.String({ description: "path:line 之类的人可读指针" }),
						excerpt: Type.Optional(Type.String()),
					}),
				),
			),
			rounds: Type.Optional(Type.Integer({ minimum: 1, maximum: LIMITS.rounds.hardMax, description: "默认 2" })),
			resume_run_id: Type.Optional(Type.String({ description: "续跑被中断的讨论：已完成的立场不会重新派发" })),
			detach: Type.Optional(Type.Boolean({ description: "默认 true；false 仅是 PI_ALLOW_FOREGROUND=1 时启用的同步测试通道" })),
		}),
		async execute(_id, params, signal, _onUpdate, ctx) {
			const config = loadAgentsConfig();
			const refusal = requireDiscussEnabled(config);
			if (refusal) return { content: [{ type: "text" as const, text: refusal }], details: { skipped: true }, isError: true };
			if (params.resume_run_id) {
				const resume = (resumeSignal?: AbortSignal) =>
					resumeDiscussion({
						runsDir: state.runsDir,
						resumeRunId: params.resume_run_id!,
						dispatch: dispatchPosition(runBatch, config, ctx.cwd ?? process.cwd(), resumeSignal),
						signal: resumeSignal,
					});
				if (params.detach === false && process.env.PI_ALLOW_FOREGROUND === "1") {
					const resumed = await resume(signal);
					await registerDecisionQuestion(state, resumed);
					return {
						content: [{ type: "text" as const, text: renderDiscussionRun(resumed, state) }],
						details: { runId: resumed.runId, state: resumed.manifest.state },
					};
				}
				const started = startDetachedDiscussion({
					pi,
					state,
					runId: params.resume_run_id,
					label: `续跑讨论 ${params.resume_run_id}`,
					cwd: ctx.cwd ?? process.cwd(),
					execute: resume,
					render: renderDiscussionRun,
					onSettled: (run) => registerDecisionQuestion(state, run),
				});
				return {
					content: [
						{
							type: "text" as const,
							text: `讨论已启动 runId=${started.runId}（jobId=${started.jobId}），完成后会通知你。查看：/codex discuss ${started.runId}`,
						},
					],
					details: started,
				};
			}
			// schema 把这些字段设成可选，是为了让"续跑"不必重抄议程；新开一场讨论时它们缺一不可。
			if (
				!params.problem?.trim() ||
				!params.options ||
				!params.criteria ||
				!params.must_answer ||
				!params.participants ||
				!params.evidence
			)
				return {
					content: [
						{
							type: "text" as const,
							text: "参数错误：新开讨论必须给 problem、options、criteria、must_answer、participants、evidence（续跑才只需 resume_run_id）。",
						},
					],
					details: { skipped: true },
					isError: true,
				};
			const entry = resolveDiscussEntry(
				{
					problem: params.problem,
					options: params.options,
					criteria: params.criteria,
					mustAnswer: params.must_answer,
					participants: params.participants,
					evidence: params.evidence,
					rounds: params.rounds,
				},
				config,
			);
			if (!entry.ok) return { content: [{ type: "text" as const, text: entry.error }], details: { skipped: true }, isError: true };
			const runId = randomUUID().slice(0, 8);
			const start = (discussionSignal?: AbortSignal) =>
				runDiscussion({
					runsDir: state.runsDir,
					runId,
					...entry,
					dispatch: dispatchPosition(runBatch, config, ctx.cwd ?? process.cwd(), discussionSignal),
					signal: discussionSignal,
				});
			if (params.detach === false && process.env.PI_ALLOW_FOREGROUND === "1") {
				const run = await start(signal);
				await registerDecisionQuestion(state, run);
				return {
					content: [{ type: "text" as const, text: renderDiscussionRun(run, state) }],
					details: { runId: run.runId, state: run.manifest.state },
				};
			}
			const started = startDetachedDiscussion({
				pi,
				state,
				runId,
				label: `讨论 ${params.problem.slice(0, 40)}`,
				cwd: ctx.cwd ?? process.cwd(),
				execute: start,
				render: renderDiscussionRun,
				onSettled: (run) => registerDecisionQuestion(state, run),
			});
			return {
				content: [
					{
						type: "text" as const,
						text: `讨论已启动 runId=${started.runId}（jobId=${started.jobId}），完成后会通知你。查看：/codex discuss ${started.runId}`,
					},
				],
				details: started,
			};
		},
	});
	pi.registerTool({
		name: "discuss_decide",
		label: "Record a discussion decision",
		description:
			"Record the main agent's decision for a discussion run. Mechanically checked: rationale evidence must exist in the fact pack, minority objections must be listed, no empty conclusions. Rejected decisions are not written.",
		promptSnippet: "Use discuss_decide to record the decision of a discuss run; rejected calls list usable evidence ids",
		parameters: Type.Object({
			run_id: Type.String({ description: "discuss 返回的讨论 run id" }),
			decision: Type.String({ description: "采纳的可选项原文，或 no-decision" }),
			rationale: Type.Array(Type.Object({ text: Type.String(), evidence_id: Type.String({ description: "事实包里的证据编号" }) }), {
				minItems: 1,
				maxItems: 3,
			}),
			disagreements: Type.Array(
				Type.Object({ agent_id: Type.String(), point: Type.String(), needs_human: Type.Optional(Type.Boolean()) }),
				{ maxItems: LIMITS.maxDisagreements },
			),
			// no-decision 也至少要有一条：没有"什么会推翻结论"，这张卡就没有可执行性。
			flip_conditions: Type.Array(Type.String(), { minItems: 1, maxItems: LIMITS.maxFlipConditions }),
		}),
		async execute(_id, params) {
			const attempt = decideDiscussion({
				dir: discussionDir(state.runsDir, params.run_id),
				input: {
					decision: params.decision,
					rationale: params.rationale.map((entry: { text: string; evidence_id: string }) => ({
						text: entry.text,
						evidenceId: entry.evidence_id,
					})),
					disagreements: params.disagreements.map((entry: { agent_id: string; point: string; needs_human?: boolean }) => ({
						agentId: entry.agent_id,
						point: entry.point,
						needsHuman: Boolean(entry.needs_human),
					})),
					flipConditions: params.flip_conditions,
				},
			});
			if (attempt.ok) {
				const pending = state.questions
					?.open()
					.find((question) => question.runId === params.run_id && question.kind === "decision");
				if (pending) await state.questions?.markAnswered(pending.questionId, params.decision);
			}
			const text = attempt.ok
				? [`裁决已落盘（讨论 ${params.run_id}）：`, attempt.decision ? projectDecision(attempt.decision) : ""].join("\n")
				: [
						`裁决被拒绝，没有落盘：${attempt.error ?? "机械校验未通过"}`,
						...(attempt.errors ?? []).map((error) => `- ${error}`),
						...(attempt.evidenceIds ? [`可用 evidenceId：${attempt.evidenceIds.join("、")}`] : []),
						...(attempt.missingMinority?.length
							? ["尚未收录的反对点：", ...attempt.missingMinority.map((entry) => `- ${entry.agentId}：${entry.point}`)]
							: []),
						"讨论仍停在 awaiting-decision；按以上提示修改后重新调用 discuss_decide。",
					].join("\n");
			return { content: [{ type: "text" as const, text }], details: { runId: params.run_id, ok: attempt.ok }, isError: !attempt.ok };
		},
	});
}
