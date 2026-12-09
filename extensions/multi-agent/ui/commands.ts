/**
 * 斜杠命令注册入口（`/codex`、`/qoder`、`/codex-jobs`、`/codex-log`、`/codex-answer`、`/agent-*`…）。
 *
 * 这一层只做三件事：解析人话参数 → 交给编排层 → 把结果渲染给人。三条边界：
 * 1. **不直接落盘**：命令只调编排/存储的公开函数，否则 UI 里会长出第二套真相；
 * 2. **派发前先预检**：brief 五项 + 配置 schema，在 spawn 之前拒绝（避免白烧额度）；
 * 3. **答案先落盘再执行**：`/codex-answer` 的预检失败必须让问题留在 open 状态，不能吞答复。
 */
import { registerMountCommand } from "./mount-command.js";
import { lintDelegateTasks } from "../core/brief-lint.js";
import { registerAnswerCommand } from "./questions.js";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState, MergeReceipt } from "../core/types.js";
import { createOrchestrator } from "../run/orchestrator.js";
import { dirSize, sh, slug } from "../core/shell.js";
import { basename, join, resolve } from "node:path";
import { summarize } from "./report.js";
import { pruneWorktrees, readMergePatchFacts } from "../bridge/git.js";
import { latestRunDir, loadThreads, pruneRuns, prepareMergeReceipt, writeMergeReceipt } from "../store/runs.js";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { mergeRefusal } from "../core/merge-gate.js";
import { AGENT_DIR, getMaxDelegations, KEEP_DAYS, KEEP_RUNS, resetMaxDelegations, RUNS_DIR, setMaxDelegations } from "../core/config.js";
import { spawnSync } from "node:child_process";
import { registerAgentCommands, registerTransportCommand } from "./agent-commands.js";
import { registerCostCommand } from "./cost-command.js";
import { jobSnapshotWriteFailures, loadJobSnapshots } from "../store/job-snapshots.js";
import { findRunsByJobId, matchSnapshot, orderAndLimitJobSnapshots } from "../store/job-query.js";

// 命令层共享同一个 orchestrator 实例：它是"派发"的唯一入口，重复创建会让调度/租约各算各的。
export function registerCommands(pi: ExtensionAPI, state: ExtensionState) {
	const { runBatch, spawnOne } = createOrchestrator(state.board, state);
	registerCostCommand(pi, state.metrics);
	// 答复续跑也要过 brief 预检：否则用户回答完才发现派发不可能成立，答案已经消费掉了。
	registerAnswerCommand(pi, state, (spec, cwd) => {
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
		ctx.ui.setStatus("codex", `${agent} 运行中…`);
		let counted = false;
		const results = await runBatch({
			onStarted: () => {
				if (state.scheduler && !counted) {
					counted = true;
					state.delegations++;
				}
			},
			task: spec,
			baseCwd,
			onProgress: (t) => ctx.ui.setStatus("codex", `${agent}: ${t.slice(0, 60)}`),
		});
		ctx.ui.setStatus("codex", "");
		ctx.ui.notify(
			`${[state.questions?.claimNotifications(results), summarize(results)].filter(Boolean).join("\n")}\n(${((Date.now() - started) / 1000).toFixed(0)}s)`,
			results.every((r) => r.status === "completed" || r.status === "awaiting") ? "info" : "error",
		);
		pruneRuns(pruneWorktrees);
	};

	pi.registerCommand("codex", {
		description: "把任务派给 codex 并等结果（后台用 delegate 工具的 detach:true）",
		handler: async (args, ctx) => dispatchCommand("codex", args ?? "", ctx),
	});

	pi.registerCommand("qoder", {
		description: "把任务派给本机 qoderclicn（credits 计费；--read 只读）",
		handler: async (args, ctx) => dispatchCommand("qoder", args ?? "", ctx),
	});

	registerJobsCommand(pi, state);
	registerRunsCommand(pi);
	registerLogCommand(pi, state);
	registerBudgetCommand(pi, state);

	registerOpenCommand(pi);
	registerMergeCommand(pi, state);

	registerAgentCommands(pi, state);
	registerTransportCommand(pi);
	registerMountCommand(pi);
}

function registerJobsCommand(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerCommand("codex-jobs", {
		description: "列出/取消后台任务：/codex-jobs [cancel <job-id|latest>]",
		handler: async (args, ctx) => {
			state.runRecovery?.refresh(state.jobs);
			if (!state.runRecovery) state.questions?.recover();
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
							`最近的后台任务是别的目录的：${job.id}（${job.label} @${job.cwd}）\n确认要杀它请显式执行：/codex-jobs cancel ${job.id}`,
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
			const loaded = loadJobSnapshots(join(AGENT_DIR, "codex-jobs"));
			const diskJobs = loaded.jobs;
			const mergedJobs = new Map(diskJobs.map((j) => [j.id, j]));
			for (const j of state.jobs.values()) mergedJobs.set(j.id, j);
			const now = ctx.cwd;
			const here = (j: { cwd?: string }) => !j.cwd || j.cwd === now;
			const ordered = orderAndLimitJobSnapshots(
				[...mergedJobs.values()].sort((a, b) => Number(here(b)) - Number(here(a)) || b.startedAt - a.startedAt),
			);
			const shortCwd = (c?: string) => (c ? c.replace(/^\/Users\/[^/]+\//, "~/") : "目录未知");
			const rows = ordered.jobs
				.map((j) => {
					const secs = ((j.finishedAt ?? Date.now()) - j.startedAt) / 1000;
					const ids = j.results.map((r) => r.id).join(" ");
					const mark = here(j) ? "★" : " ";
					return `${mark} ${j.id}  ${j.status.padEnd(7)} ${secs.toFixed(0)}s  ${j.label}  @${shortCwd(j.cwd)}${ids ? `\n      run: ${ids}` : ""}`;
				})
				.join("\n");
			ctx.ui.notify(
				(state.questions ? `待答问题：\n${state.questions.listing()}\n\n` : "") +
					(state.leases
						? "共享租约仅覆盖同主机/仓库/quotaGroup 且开启开关的桥接任务；外部手动 Codex 与未开启的 Pi 不在额度内。\n\n"
						: "") +
					(rows ? `后台任务：\n${rows}\n\n进度：/codex-log latest | 取消：/codex-jobs cancel latest` : "（没有后台任务）") +
					(ordered.remaining ? `\n还有 ${ordered.remaining} 条更早的记录，见 ~/.pi/agent/codex-jobs` : "") +
					(loaded.skipped ? `\n跳过 ${loaded.skipped} 条损坏快照。` : "") +
					(jobSnapshotWriteFailures ? `\n快照写入/清理失败 ${jobSnapshotWriteFailures} 次。` : ""),
				"info",
			);
		},
	});
}

function registerRunsCommand(pi: ExtensionAPI) {
	pi.registerCommand("codex-runs", {
		description: "查看 codex 运行目录占用；/codex-runs prune 立即清理",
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
			const threads = Object.entries(loadThreads())
				.sort((a, b) => b[1].lastActiveAt - a[1].lastActiveAt)
				.slice(0, 8)
				.map(
					([n, r]) =>
						`  ${n} → ${r.threadId.slice(0, 8)}（${Math.round((Date.now() - r.lastActiveAt) / 60000)} 分钟前，${r.runs} 轮）`,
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

function registerLogCommand(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerCommand("codex-log", {
		description: "看派发进展：/codex-log [run-id|latest] [行数]；/codex-log job <job-id> 聚合后台任务的所有 run",
		handler: async (args, ctx) => {
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			// /codex-log job <job-id>：聚合一个后台任务下的所有 run（并行/chain 各有自己的 run）
			if (parts[0] === "job") {
				return showJobLogs(state, parts, ctx);
			}
			const which = parts[0] && parts[0] !== "latest" ? parts[0] : latestRunDir();
			if (!which) return ctx.ui.notify(`还没有任何 run（${RUNS_DIR}）`, "warning");
			const runDir = join(RUNS_DIR, which);
			const n = Number(parts[1]) || 24;
			let status = "?";
			let head = "";
			try {
				const m = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
				status = `${m.agent ?? "?"} ${m.status ?? "?"}${m.durationMs ? ` ${(m.durationMs / 1000).toFixed(1)}s` : ""}${
					m.verify ? ` verify=${m.verify}` : ""
				}`;
				head = m.error ? `\n错误：${String(m.error).slice(0, 300)}` : "";
			} catch {
				/* meta 可能还没写 */
			}
			let tail = "";
			try {
				tail = readFileSync(join(runDir, "progress.log"), "utf8").trimEnd().split("\n").slice(-n).join("\n");
			} catch {
				tail = "（还没有 progress.log；老版本 run 只有 events.jsonl）";
			}
			let native = "";
			try {
				const m = JSON.parse(readFileSync(join(runDir, "meta.json"), "utf8"));
				if (m.configDir && m.threadId) {
					native = `\nqoder 原生会话（全量，含工具返回）：${m.configDir}/projects/*/${m.threadId}.jsonl`;
				}
			} catch {
				/* ignore */
			}
			ctx.ui.notify(
				[`${which}  ${status}${head}`, "", tail, "", `实时跟：tail -f ${join(runDir, "progress.log")}${native}`].join("\n"),
				"info",
			);
		},
	});
}

function registerBudgetCommand(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerCommand("codex-budget", {
		description: "查看/修改本会话派发上限：/codex-budget [n]",
		handler: async (args, ctx) => {
			const v = (args ?? "").trim();
			if (!v) return ctx.ui.notify(`本会话已派发 ${state.delegations} 次，上限 ${getMaxDelegations()}`, "info");
			if (v === "reset") {
				const restored = resetMaxDelegations();
				return ctx.ui.notify(`codex: 上限已恢复默认 ${restored}`, "info");
			}
			const n = Number(v);
			if (!Number.isFinite(n) || n <= 0) return ctx.ui.notify("用法：/codex-budget <正整数> | reset", "warning");
			setMaxDelegations(n);
			ctx.ui.notify(
				`codex: 上限已提高到 ${n}（写入 ${join(AGENT_DIR, "codex-budget.json")}，重启/重载后仍生效；/codex-budget reset 恢复默认）`,
				"info",
			);
		},
	});
}

function registerOpenCommand(pi: ExtensionAPI) {
	pi.registerCommand("codex-open", {
		description: "打开某次 codex 运行的产物目录：/codex-open [run-id 前缀]（默认最新）",
		handler: async (args, ctx) => {
			const ref = (args ?? "").trim();
			let dir = "";
			try {
				const dirs = (readdirSync(RUNS_DIR, { withFileTypes: true }) as any[])
					.filter((e: any) => e.isDirectory())
					.map((e: any) => e.name)
					.sort()
					.reverse();
				const hit = ref ? dirs.find((d: string) => d.includes(ref)) : dirs[0];
				if (hit) dir = join(RUNS_DIR, hit);
			} catch {
				dir = "";
			}
			if (!dir) return ctx.ui.notify(`没找到 run${ref ? `（${ref}）` : ""}；先 /codex-runs 看看`, "warning");
			const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
			try {
				spawnSync(opener, [dir], { stdio: "ignore" });
				ctx.ui.notify(`已打开 ${dir}`, "info");
			} catch {
				ctx.ui.notify(`打开失败；目录是 ${dir}`, "warning");
			}
		},
	});
}

function registerMergeCommand(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerCommand("codex-merge", {
		description: "把某次 worktree 运行的补丁合并回当前工作区：/codex-merge [run-id 前缀]",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const forceMerge = /--force(?![\w-])/.test(raw);
			const m = raw.match(/--verify\s+("[^"]+"|'[^']+'|\S+)/);
			const override = m ? m[1].replace(/^["']|["']$/g, "") : "";
			const ref = raw.replace(/--no-verify|--force(?![\w-])|--verify\s+("[^"]+"|'[^']+'|\S+)/g, "").trim();
			let meta: any;
			let dir = "";
			try {
				const dirs = (readdirSync(RUNS_DIR, { withFileTypes: true }) as any[])
					.filter((e: any) => e.isDirectory())
					.map((e: any) => e.name)
					.sort()
					.reverse();
				const hit = ref ? dirs.find((d: string) => d.includes(ref)) : dirs[0];
				if (!hit) return ctx.ui.notify(`没找到 run${ref ? `（${ref}）` : ""}`, "warning");
				dir = join(RUNS_DIR, hit);
				meta = JSON.parse(readFileSync(join(dir, "meta.json"), "utf8"));
			} catch {
				return ctx.ui.notify("读不到 meta.json", "warning");
			}
			if (!meta?.patch || !existsSync(meta.patch)) {
				return ctx.ui.notify(`这次运行没有补丁（${meta?.worktree ? "worktree 里没改动" : "不是 worktree 运行"}）`, "warning");
			}

			// 状态门禁（fail-closed）：外部 agent 自己没有报 completed 时默认不许合并。
			// 业界共识是「红了就不进主干」，而不是「先合进去再说」——一次错误的合并要人来回滚，
			// 代价远高于让 agent 再来一轮。确需合并（比如 partial 只是验证没跑）用 --force 显式确认。
			const refusal = mergeRefusal({
				declared: String(meta?.structured?.status ?? meta?.status ?? ""),
				runDir: dir,
				ref,
				blocker: String(meta?.structured?.blocker ?? ""),
				force: forceMerge,
			});
			if (refusal) return ctx.ui.notify(refusal, "warning");

			// 验证门禁：先在 worktree 里跑测试，绿灯才允许并回主工作区
			const verifyCmd = /--no-verify/.test(raw) ? "" : override || meta.verify || "";
			let memoryVerifyExit: number | null = null;
			if (verifyCmd) {
				if (!meta.worktree) return ctx.ui.notify(`这次不是 worktree 运行，没法先验证；去 ${dir} 手工看`, "warning");
				ctx.ui.setStatus("codex", `验证中：${verifyCmd}`);
				const vr = spawnSync("bash", ["-lc", verifyCmd], {
					cwd: meta.worktree,
					encoding: "utf8",
					timeout: 600_000,
					maxBuffer: 32 * 1024 * 1024,
				});
				ctx.ui.setStatus("codex", "");
				memoryVerifyExit = vr.status;
				const out = `${vr.stdout ?? ""}${vr.stderr ?? ""}`;
				try {
					writeFileSync(join(dir, "verify.log"), `$ ${verifyCmd}\n${out}\n[exit ${vr.status}]\n`);
				} catch {
					/* ignore */
				}
				if (vr.status !== 0) {
					const tail = out.trim().split("\n").slice(-15).join("\n");
					return ctx.ui.notify(
						`验证未通过（exit ${vr.status}）→ **不合并**。\n$ ${verifyCmd}\n${tail}\n\nworktree 保留：${meta.worktree}（修好后再 /codex-merge）`,
						"error",
					);
				}
				ctx.ui.notify(`验证通过：${verifyCmd}`, "info");
			}

			await applyMergePatch(state, ctx, { dir, meta, verifyCmd, memoryVerifyExit });
		},
	});
}

function showJobLogs(state: ExtensionState, parts: string[], ctx: ExtensionContext) {
	const jobId = parts[1];
	if (!jobId) return ctx.ui.notify("用法：/codex-log job <job-id>（id 见 /codex-jobs）", "warning");
	const found = state.jobs.get(jobId)
		? { job: state.jobs.get(jobId)!, matchedBy: "id" as const }
		: matchSnapshot(loadJobSnapshots(join(AGENT_DIR, "codex-jobs")).jobs, jobId);
	if (found?.matchedBy === "ambiguous")
		return ctx.ui.notify(`匹配到 ${found.matches?.length ?? 0} 个，请用完整 id：${found.matches?.join("、")}`, "warning");
	const selected = found?.job;
	const requestedDirs = selected?.runDirs ?? [];
	let dirs: { d: string; m: any }[] = [];
	const metaMatches = findRunsByJobId(RUNS_DIR, selected?.id ?? jobId);
	const metaDirs = new Map(metaMatches.dirs.map((dir, index) => [dir, metaMatches.metas[index]]));
	try {
		dirs = readdirSync(RUNS_DIR)
			.map((d) => {
				try {
					const m = JSON.parse(readFileSync(join(RUNS_DIR, d, "meta.json"), "utf8"));
					return metaDirs.has(d) ||
						m.jobId === (selected?.id ?? jobId) ||
						requestedDirs.some((x) => x === d || d.startsWith(x) || x.startsWith(d))
						? { d, m }
						: undefined;
				} catch {
					return undefined;
				}
			})
			.filter((x): x is { d: string; m: any } => !!x)
			.sort((x, y) => String(x.d).localeCompare(String(y.d)));
	} catch {
		dirs = [];
	}
	if (!dirs.length) return ctx.ui.notify(`job ${selected?.id ?? jobId} 还没有产生 run（可能刚启动，再看一次）`, "warning");
	const n = Number(parts[2]) || 6;
	const body = dirs
		.map(({ d, m }) => {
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
			return `── ${d}  ${m.agent ?? "?"} ${m.status ?? "?"}${m.verify ? ` verify=${m.verify}` : ""}\n${tail}`;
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

async function applyMergePatch(
	state: ExtensionState,
	ctx: ExtensionContext,
	{ dir, meta, verifyCmd, memoryVerifyExit }: { dir: string; meta: any; verifyCmd: string; memoryVerifyExit: number | null },
) {
	const cwd = resolve(ctx.cwd ?? process.cwd(), ".");
	let receipt: MergeReceipt | undefined;
	if (state.metrics && verifyCmd && memoryVerifyExit === 0) {
		try {
			receipt = prepareMergeReceipt(dir, meta.patch, verifyCmd, memoryVerifyExit, () =>
				readMergePatchFacts(meta.worktree, meta.patch),
			);
		} catch {
			ctx.ui.notify("无法采集合并凭据；本次即使应用成功也不计入 merged", "warning");
		}
	}
	const r = spawnSync("git", ["apply", "--3way", meta.patch], { cwd, encoding: "utf8" });
	if (r.status === 0) {
		if (receipt) {
			try {
				writeMergeReceipt(dir, receipt);
			} catch {
				ctx.ui.notify("补丁已应用，但 merge.json 写入失败；不计入 merged，请人工核对，勿重复应用补丁", "warning");
			}
		}
		if (state.memory) await state.memory.merge(cwd, basename(dir), meta.patch, verifyCmd, memoryVerifyExit);
		if (meta.worktree) sh("git", ["worktree", "remove", "--force", meta.worktree], cwd, 20000);
		ctx.ui.notify(`已合并 ${meta.patch}\n${meta.patchStat ?? ""}\n（worktree 已拆除；不放心就 git diff 看一眼）`, "info");
	} else {
		ctx.ui.notify(
			`合并失败（冲突？）：\n${(r.stderr || r.stdout || "").slice(-600)}\nworktree 保留在 ${meta.worktree}，可手工处理`,
			"error",
		);
	}
}
