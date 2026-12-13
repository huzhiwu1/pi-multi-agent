/**
 * 斜杠命令注册入口（`/codex`、`/qoder`、`/agent`）。
 *
 * 这一层只做三件事：解析人话参数 → 交给编排层 → 把结果渲染给人。三条边界：
 * 1. **不直接落盘**：命令只调编排/存储的公开函数，否则 UI 里会长出第二套真相；
 * 2. **派发前先预检**：brief 五项 + 配置 schema，在 spawn 之前拒绝（避免白烧额度）；
 * 3. **答案先落盘再执行**：`/codex answer` 的预检失败必须让问题留在 open 状态，不能吞答复。
 */
import { createCommandRouter, type CommandRegistrar } from "./command-router.js";
import type { MergeOutcome } from "./merge-action.js";
import { createControlService } from "../run/control-service.js";
import { readDagManifest, renderTaskBoard, summarizeTaskBoard } from "./tasks-view.js";
import { readReceipt } from "../store/receipt.js";
import { readIdentity } from "../core/run-identity.js";
import { renderTimeline, unansweredCount } from "./messages-view.js";
import { renderLogTimeline } from "./log-view.js";
import { describeJobLoad, registerFollowCommand } from "./follow-view.js";
import { registerBoardCommand } from "./board-command.js";
import { appendRunCard, createRunCardComponent } from "./run-card.js";
import { registerDiscussCommand } from "./discuss-view.js";
import { registerOrchestrationCommand } from "./orchestration-command.js";

/** 按前缀找 run 目录（与 /codex merge 的匹配口径一致：包含即命中，取最新一个）。 */
function findRunDirByPrefix(ref: string): string | undefined {
	try {
		const hit = readdirSync(RUNS_DIR, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && entry.name.includes(ref))
			.map((entry) => entry.name)
			.sort()
			.reverse()[0];
		return hit ? join(RUNS_DIR, hit) : undefined;
	} catch {
		return undefined;
	}
}
import { registerResumeCommand } from "./resume-command.js";
import { AGENT_RUN_STATUS_KEY } from "./agent-status.js";
import { registerOpenCommand } from "./receipt-view.js";
import { registerSteerCommand } from "./steer-command.js";
import { registerMountCommand } from "./mount-command.js";
import { lintDelegateTasks } from "../core/brief-lint.js";
import { registerAnswerCommand } from "./answer-ui.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState } from "../core/types.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { dirSize, slug } from "../core/shell.js";
import { join, resolve } from "node:path";
import { summarize } from "./report.js";
import { pruneWorktrees } from "../bridge/git.js";
import { latestRunDir, pruneRuns } from "../store/runs.js";
import { namedSessions } from "../store/session-index.js";
import { readFileSync, readdirSync } from "node:fs";
import { AGENT_DIR, getMaxDelegations, KEEP_DAYS, KEEP_RUNS, resetMaxDelegations, RUNS_DIR, setMaxDelegations } from "../core/config.js";
import { registerAgentCommands, registerTransportCommand } from "./agent-commands.js";
import { registerCostCommand } from "./cost-command.js";
import { archiveStaleJobs, jobSnapshotWriteFailures, loadJobSnapshots } from "../store/job-snapshots.js";
import { findRunsByJobId, matchSnapshot, orderAndLimitJobSnapshots } from "../store/job-query.js";

// 命令层共享同一个 orchestrator 实例：它是"派发"的唯一入口，重复创建会让调度/租约各算各的。
export function registerCommands(pi: ExtensionAPI, state: ExtensionState) {
	// 运行卡渲染器：条目是静态的，但组件**不缓存**——每次重绘重读事件流尾部，
	// 于是运行期间（底部 widget 每 400ms 重绘一次）卡片会跟着跑。
	pi.registerEntryRenderer("agent-run", (entry, options, theme) => {
		const data = entry.data as { runId?: string; runDir?: string } | undefined;
		if (!data?.runDir || !data.runId) return undefined;
		// `createRunCardComponent` 的鸭子类型（render + invalidate）就是 Pi 的 Component 契约，
		// 只是没有继承 pi-tui 的类，这里需要一次类型断言。
		return createRunCardComponent(data.runDir, data.runId, options.expanded, {
			bold: (text: string) => theme.bold(text),
			fg: (color: string, text: string) => theme.fg(color as never, text),
		}) as never;
	});
	const { codex, agent, register } = createCommandRouter();
	const { runBatch, spawnOne } = createOrchestrator(state.board, state);
	registerCostCommand(codex, state.metrics);
	// 答复续跑也要过 brief 预检：否则用户回答完才发现派发不可能成立，答案已经消费掉了。
	registerAnswerCommand(codex, state, (spec, cwd) => {
		const diagnostics = lintDelegateTasks([spec], cwd);
		if (diagnostics.errors.length) throw new Error(diagnostics.errors.join("\n"));
		if (diagnostics.warnings.length) state.uiCtx?.ui.notify(diagnostics.warnings.join("\n"), "warning");
		return spawnOne(spec, cwd, undefined, undefined, () => state.delegations++);
	});
	const dispatchCommand = async (agent: AgentName, args: string, ctx: ExtensionContext, profileHint?: string) => {
		state.lastCtx = ctx;
		state.uiCtx = ctx;
		const raw = (args ?? "").trim();
		if (!raw) return ctx.ui.notify(`用法：/${agent === "qoder" ? "qoder" : "codex"} <任务描述> [--read] [--verify "命令"]`, "warning");
		const sandbox = /--read/.test(raw) ? "read" : "workspace";
		const vm = raw.match(/--verify\s+("[^"]+"|'[^']+'|\S+)/);
		const verify = vm ? vm[1].replace(/^["']|["']$/g, "") : undefined;
		const pm = raw.match(/--profile\s+(\S+)/);
		const profile = pm?.[1] ?? profileHint;
		const task = raw.replace(/--read|--profile\s+\S+|--verify\s+("[^"]+"|'[^']+'|\S+)/g, "").trim();
		const spec = { task, sandbox, name: slug(task, 28), agent, verify, profile };
		const baseCwd = resolve(ctx.cwd ?? process.cwd(), ".");
		const diagnostics = lintDelegateTasks([spec], baseCwd);
		if (diagnostics.errors.length) return ctx.ui.notify(diagnostics.errors.join("\n"), "error");
		if (diagnostics.warnings.length) ctx.ui.notify(diagnostics.warnings.join("\n"), "warning");
		if (!state.scheduler) state.delegations++;
		const started = Date.now();
		ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, `▶ ${agent} · …`);
		let counted = false;
		const cards = { count: 0 };
		const results = await runBatch({
			onStarted: (run: { runId: string; runDir: string }) => {
				if (state.scheduler && !counted) {
					counted = true;
					state.delegations++;
				}
				// 斜杠派发与工具派发共用同一条插卡路径（单一源：上限、去重、失败吞掉都在那里）
				appendRunCard(pi, cards, run);
			},
			task: spec,
			baseCwd,
			onProgress: (t) => ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, `▶ ${agent} · ${t.slice(0, 40)}`),
		});
		ctx.ui.setStatus(AGENT_RUN_STATUS_KEY, undefined);
		ctx.ui.notify(
			`${[state.questions?.claimNotifications(results), summarize(results)].filter(Boolean).join("\n")}\n(${((Date.now() - started) / 1000).toFixed(0)}s)`,
			results.every((r) => r.status === "completed" || r.status === "awaiting") ? "info" : "error",
		);
		pruneRuns(pruneWorktrees);
	};

	registerOrchestrationCommand(codex, state);
	registerJobsCommand(codex, state);
	registerDiscussCommand(codex, state);
	registerRunsCommand(codex);
	registerLogCommand(codex, state);
	registerFollowCommand(codex, state);
	registerBoardCommand(codex, state);
	// 会话里插一张"运行卡"：事件流实时可见 + Ctrl+O 展开。这就是 Pi subagent 那种诊断视图，
	// 与底部 widget（结论式摘要）分工不同：这里回答"它一条条在干什么"。
	codex.addCommand("watch", {
		description: "把某个 run 的运行卡插进对话（实时 + Ctrl+O 展开）：/codex watch [run-id|latest]",
		handler: async (args, ctx) => {
			const want = (args ?? "").trim();
			// `latestRunDir()` 只认最新一个；指定 run-id 时按前缀自己找（与 /codex follow 同口径）。
			const runDir =
				want === "" || want === "latest"
					? latestRunDir()
					: (() => {
							try {
								const prefix = want;
								const hit = readdirSync(state.runsDir)
									.filter((name) => name.startsWith(prefix))
									.sort()
									.at(-1);
								return hit ? join(state.runsDir, hit) : undefined;
							} catch {
								return undefined;
							}
						})();
			if (!runDir) return ctx.ui.notify(`没找到 run（${state.runsDir}）`, "warning");
			const runId = runDir.split("/").pop() ?? runDir;
			pi.appendEntry("agent-run", { runId, runDir });
			ctx.ui.notify(`已插入运行卡：${runId}（Ctrl+O 展开全部事件）`, "info");
		},
	});
	registerSteerCommand(codex, state.liveSessions, state);
	registerBudgetCommand(codex, state);
	registerOpenCommand(codex);
	registerMergeCommand(codex, state);
	registerResumeCommand(codex, state);
	registerAgentCommands(agent, state);
	registerTransportCommand(agent);
	registerMountCommand(agent);
	register(
		pi,
		(args, ctx) => dispatchCommand("codex", args, ctx),
		(args, ctx) => dispatchCommand("qoder", args, ctx),
	);
}

function registerJobsCommand(router: CommandRegistrar, state: ExtensionState) {
	router.addCommand("jobs", {
		description: "列出/取消后台任务：/codex jobs [--status running|done|failed] [cancel <job-id|latest>]",
		handler: async (args, ctx) => {
			state.runRecovery?.refresh(state.jobs);
			if (!state.runRecovery) await state.questions?.recover();
			const a0 = (args ?? "").trim();
			if (a0.startsWith("cancel")) {
				const want = a0.replace(/^cancel\s*/, "").trim();
				const running = [...state.jobs.values()].filter((j) => j.status === "running");
				const job = want && want !== "latest" ? state.jobs.get(want) : running.sort((x, y) => y.startedAt - x.startedAt)[0];
				if (!job) return ctx.ui.notify("没有匹配的运行中任务", "warning");
				if (!want || want === "latest") {
					// 跨目录误杀代价太大：latest 落在别的目录时，要求显式 job id
					if (job.cwd && job.cwd !== ctx.cwd)
						return ctx.ui.notify(
							`最近的后台任务是别的目录的：${job.id}（${job.label} @${job.cwd}）\n确认要杀它请显式执行：/codex jobs cancel ${job.id}`,
							"warning",
						);
				}
				if (job.status !== "running") return ctx.ui.notify(`${job.id} 已是 ${job.status}`, "info");
				if (state.runRecovery && !job.abort)
					return ctx.ui.notify("该任务从磁盘恢复，无法通过本会话取消；请在原 Pi 会话取消或人工核对进程", "warning");
				job.abort?.();
				job.status = "failed";
				job.finishedAt = Date.now();
				return ctx.ui.notify(`已取消 ${job.id}（日志与 worktree 保留在 ~/.pi/agent/codex-runs）`, "info");
			}
			// `--status running|done|failed|all`：列表默认全给，但只关心某类时能立刻收窄。
			const statusArg = a0.match(/--status(?:[=\s]+)(\w+)/)?.[1] ?? "";
			const wantStatus = ["running", "done", "failed", "cancelled"].includes(statusArg) ? statusArg : "";
			const archived = archiveStaleJobs(join(AGENT_DIR, "codex-jobs"));
			const loaded = loadJobSnapshots(join(AGENT_DIR, "codex-jobs"), { liveIds: new Set(state.jobs.keys()) });
			const diskJobs = loaded.jobs;
			const mergedJobs = new Map(diskJobs.map((j) => [j.id, j]));
			for (const j of state.jobs.values()) mergedJobs.set(j.id, j);
			const now = ctx.cwd;
			const here = (j: { cwd?: string }) => !j.cwd || j.cwd === now;
			const ordered = orderAndLimitJobSnapshots(
				[...mergedJobs.values()]
					.filter((j) => !wantStatus || j.status === wantStatus)
					.sort((a, b) => Number(here(b)) - Number(here(a)) || b.startedAt - a.startedAt),
			);
			const shortCwd = (c?: string) => (c ? c.replace(/^\/Users\/[^/]+\//, "~/") : "目录未知");
			const rows = ordered.jobs
				.map((j) => {
					const secs = ((j.finishedAt ?? Date.now()) - j.startedAt) / 1000;
					const ids = j.results.map((r) => r.id).join(" ");
					const mark = here(j) ? "★" : " ";
					// 三列补充（attempt / 续跑 / 距空闲上限剩余）：回答"这个作业烧了几次额度、还剩多少静默预算"
					const load = describeJobLoad(j);
					return `${mark} ${j.id}  ${j.status.padEnd(7)} ${secs.toFixed(0)}s  ${load}  ${j.label}  @${shortCwd(j.cwd)}${ids ? `\n      run: ${ids}` : ""}`;
				})
				.join("\n");
			ctx.ui.notify(
				(state.questions ? `待答问题：\n${state.questions.listing()}\n\n` : "") +
					(state.leases
						? "共享租约仅覆盖同主机/仓库/quotaGroup 且开启开关的桥接任务；外部手动 Codex 与未开启的 Pi 不在额度内。\n\n"
						: "") +
					(rows
						? `后台任务${wantStatus ? `（${wantStatus}）` : ""}：\n${rows}\n\n进度：/codex log latest | 取消：/codex jobs cancel latest`
						: wantStatus
							? `（没有 ${wantStatus} 状态的后台任务）`
							: "（没有后台任务）") +
					(ordered.remaining ? `\n还有 ${ordered.remaining} 条更早的记录，见 ~/.pi/agent/codex-jobs` : "") +
					(loaded.skipped ? `\n跳过 ${loaded.skipped} 条损坏快照。` : "") +
					(jobSnapshotWriteFailures ? `\n快照写入/清理失败 ${jobSnapshotWriteFailures} 次。` : "") +
					(archived ? `\n已归档 ${archived} 条超过 24 小时的旧任务到 ~/.pi/agent/codex-jobs/archive/` : ""),
				"info",
			);
		},
	});
}

function registerRunsCommand(router: CommandRegistrar) {
	router.addCommand("runs", {
		description: "查看 codex 运行目录占用；/codex runs prune 立即清理",
		handler: async (args, ctx) => {
			if ((args ?? "").trim() === "prune") {
				const r = pruneRuns(pruneWorktrees);
				return ctx.ui.notify(`codex: 清理 ${r.removed} 个 run，剩余 ${(r.bytes / 1024 / 1024).toFixed(1)} MB`, "info");
			}
			let dirs: string[] = [];
			try {
				dirs = readdirSync(RUNS_DIR).sort().reverse().slice(0, 15);
			} catch {
				dirs = [];
			}
			const total = dirSize(RUNS_DIR);
			// 会话清单改从编排日志投影（B4：会话只存指针；`codex-threads.json` 已删除，不读不迁）。
			const threads = namedSessions(8).map(
				(session) =>
					`  ${session.name} → ${session.threadId.slice(0, 8)}（${Math.round((Date.now() - session.lastActiveAt) / 60000)} 分钟前，${session.runs} 轮）`,
			);
			ctx.ui.notify(
				[
					`目录 ${RUNS_DIR} · ${(total / 1024 / 1024).toFixed(1)} MB / 上限 ${KEEP_RUNS} 个 · ${KEEP_DAYS} 天 · 200MB`,
					"最近 run：",
					...dirs.map((d) => `  ${d}`),
					threads.length ? "会话索引：\n" : "",
					...threads,
				]
					.filter(Boolean)
					.join("\n"),
				"info",
			);
		},
	});
}

function registerLogCommand(router: CommandRegistrar, state: ExtensionState) {
	router.addCommand("log", {
		description: "看派发进展：/codex log [run-id|latest] [行数]；/codex log job <job-id> 聚合后台任务的所有 run",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			// /codex log job <job-id>：聚合一个后台任务下的所有 run（并行/chain 各有自己的 run）
			if (parts[0] === "job") {
				return showJobLogs(state, parts, ctx);
			}
			const which = parts[0] && parts[0] !== "latest" ? parts[0] : latestRunDir();
			if (!which) return ctx.ui.notify(`还没有任何 run（${RUNS_DIR}）`, "warning");
			const runDir = join(RUNS_DIR, which);
			const n = Number(parts[1]) || 24;
			// 状态行来自回执（meta 退役 C1）：运行中的 run 还没有回执，那就什么也不编造。
			let status = "?";
			let head = "";
			try {
				const receipt = readReceipt(runDir);
				if (receipt) {
					const verify = receipt.evidence?.verify;
					status = `${receipt.agent ?? "?"} ${receipt.sourceStatus ?? receipt.status}${
						receipt.durationMs ? ` ${(receipt.durationMs / 1000).toFixed(1)}s` : ""
					}${verify ? ` verify=${verify}` : ""}`;
					head = receipt.evidence?.error ? `\n错误：${String(receipt.evidence.error).slice(0, 300)}` : "";
				}
			} catch {
				/* 回执可能还没写 */
			}
			let tail = "";
			try {
				tail = readFileSync(join(runDir, "progress.log"), "utf8").trimEnd().split("\n").slice(-n).join("\n");
			} catch {
				tail = "（还没有 progress.log；老版本 run 只有 events.jsonl）";
			}
			// 会话 id 与账户目录在身份文件里（派发期就在场，且 run 被打断时没有回执）。
			let native = "";
			try {
				const identity = readIdentity(runDir);
				if (identity?.configDir && identity?.threadId) {
					native = `\nqoder 原生会话（全量，含工具返回）：${identity.configDir}/projects/*/${identity.threadId}.jsonl`;
				}
			} catch {
				/* ignore */
			}
			// 时间线来自 events.jsonl：progress.log 对 SDK 传输几乎为空（实测 1 行），
			// 真正能回答"它在做什么"的是事件流（阶段 / 心跳 / 工具调用）。
			const viewed = renderLogTimeline(runDir);
			ctx.ui.notify(
				[
					`${which}  ${status}${head}`,
					"",
					...viewed.lines,
					"",
					tail,
					"",
					`实时跟：tail -f ${join(runDir, "progress.log")}${native}`,
				].join("\n"),
				viewed.stalled ? "warning" : "info",
			);
		},
	});
}

function registerBudgetCommand(router: CommandRegistrar, state: ExtensionState) {
	router.addCommand("budget", {
		description: "查看/修改本会话派发上限：/codex budget [n]",
		handler: async (args, ctx) => {
			const v = (args ?? "").trim();
			if (!v) return ctx.ui.notify(`本会话已派发 ${state.delegations} 次，上限 ${getMaxDelegations()}`, "info");
			if (v === "reset") {
				const restored = resetMaxDelegations();
				return ctx.ui.notify(`codex: 上限已恢复默认 ${restored}`, "info");
			}
			const n = Number(v);
			if (!Number.isFinite(n) || n <= 0) return ctx.ui.notify("用法：/codex budget <正整数> | reset", "warning");
			setMaxDelegations(n);
			ctx.ui.notify(
				`codex: 上限已提高到 ${n}（写入 ${join(AGENT_DIR, "codex-budget.json")}，重启/重载后仍生效；/codex budget reset 恢复默认）`,
				"info",
			);
		},
	});
}

function registerMergeCommand(router: CommandRegistrar, state: ExtensionState) {
	router.addCommand("messages", {
		description: "看某个 run 的消息时间线：/codex messages [run-id 前缀] [--unanswered]",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const onlyUnanswered = /--unanswered/.test(raw);
			const ref = raw.replace(/--unanswered/g, "").trim();
			// latestRunDir() 不接受参数：带前缀时自己扫 runs 目录（与 /codex merge 的前缀匹配同口径）。
			const target = ref ? findRunDirByPrefix(ref) : latestRunDir();
			if (!target) return ctx.ui.notify(`没找到 run${ref ? `（${ref}）` : ""}`, "warning");
			const count = unansweredCount(target);
			ctx.ui.notify(
				[`${target.split("/").pop()}（未答 ${count}）`, ...renderTimeline(target, { onlyUnanswered })].join("\n"),
				"info",
			);
		},
	});
	router.addCommand("tasks", {
		description: "看 DAG 批次的任务看板：/codex tasks [batch-id 前缀]（状态/依赖/产物）",
		handler: async (args, ctx) => {
			const { manifest, batch, error } = readDagManifest((args ?? "").trim() || undefined);
			if (error || !manifest) return ctx.ui.notify(error ?? "读不到任务清单", "warning");
			ctx.ui.notify([summarizeTaskBoard(manifest), ...renderTaskBoard(manifest)].join("\n"), "info");
			return void batch;
		},
	});
	router.addCommand("merge", {
		description: "把某次 worktree 运行的补丁合并回当前工作区：/codex merge [run-id 前缀] [--force] [--verify <cmd>]",
		handler: async (args, ctx) => {
			// 单一实现：命令与 codex_merge 工具都走 performMerge（门禁与文案不会两边漂）。
			const ui = {
				notify: (message: string, level: "info" | "warning" | "error") => ctx.ui.notify(message, level),
				setStatus: (key: string, text: string | undefined) => ctx.ui.setStatus(key, text),
				statusKey: AGENT_RUN_STATUS_KEY,
				cwd: ctx.cwd,
			};
			const outcome: MergeOutcome = await createControlService().merge(args ?? "", ui, state);
			return void outcome;
		},
	});
}

function showJobLogs(state: ExtensionState, parts: string[], ctx: ExtensionContext) {
	const jobId = parts[1];
	if (!jobId) return ctx.ui.notify("用法：/codex log job <job-id>（id 见 /codex jobs）", "warning");
	const found = state.jobs.get(jobId)
		? { job: state.jobs.get(jobId)!, matchedBy: "id" as const }
		: matchSnapshot(loadJobSnapshots(join(AGENT_DIR, "codex-jobs"), { liveIds: new Set(state.jobs.keys()) }).jobs, jobId);
	if (found?.matchedBy === "ambiguous")
		return ctx.ui.notify(`匹配到 ${found.matches?.length ?? 0} 个，请用完整 id：${found.matches?.join("、")}`, "warning");
	const selected = found?.job;
	const requestedDirs = selected?.runDirs ?? [];
	// 归属：日志（findRunsByJobId）+ 身份文件（attempt.json 的 jobId）；展示：回执。
	// 判据里不再有 meta.json（C1）。
	const requested = selected?.id ?? jobId;
	const dirs: { d: string; receipt?: ReturnType<typeof readReceipt> }[] = [];
	const journalMatches = findRunsByJobId(RUNS_DIR, requested);
	const journalDirs = new Set(journalMatches.dirs);
	try {
		for (const d of readdirSync(RUNS_DIR)) {
			const identity = readIdentity(join(RUNS_DIR, d));
			const hit =
				journalDirs.has(d) ||
				identity?.jobId === requested ||
				requestedDirs.some((x) => x === d || d.startsWith(x) || x.startsWith(d));
			if (hit) dirs.push({ d, receipt: readReceipt(join(RUNS_DIR, d)) });
		}
		dirs.sort((x, y) => String(x.d).localeCompare(String(y.d)));
	} catch {
		dirs.length = 0;
	}
	if (!dirs.length) return ctx.ui.notify(`job ${selected?.id ?? jobId} 还没有产生 run（可能刚启动，再看一次）`, "warning");
	const n = Number(parts[2]) || 6;
	const body = dirs
		.map(({ d, receipt }) => {
			let tail = "";
			try {
				tail = readFileSync(join(RUNS_DIR, d, "progress.log"), "utf8")
					.trimEnd()
					.split("\n")
					.slice(-n)
					.join("\n");
			} catch {
				tail = "（无 progress.log）";
			}
			const verify = receipt?.evidence?.verify;
			return `── ${d}  ${receipt?.agent ?? "?"} ${receipt?.sourceStatus ?? "运行中/无回执"}${verify ? ` verify=${verify}` : ""}\n${tail}`;
		})
		.join("\n\n");
	return ctx.ui.notify(
		[
			`${found?.matchedBy === "run" ? "（按 run 目录匹配）" : ""}job ${selected?.id ?? jobId}：${dirs.length} 个 run`,
			"",
			body,
			"",
			`跟全部：tail -f ${RUNS_DIR}/*/progress.log`,
		].join("\n"),
		"info",
	);
}
