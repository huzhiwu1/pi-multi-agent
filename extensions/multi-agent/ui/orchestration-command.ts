/**
 * `/codex orchestration`：B0.5 的观测面。
 *
 * 为什么先做只读命令：端口接通后如果没有任何地方能看它，reload 之后用户无法判断
 * "到底开没开、有没有在跑"。这条命令只读三样东西——开关状态、调度状态、各 run 的相位——
 * 不派发、不起进程、不写任何文件。
 */
import type { ExtensionState } from "../core/types.js";
import type { CommandRegistrar } from "./command-router.js";

export function registerOrchestrationCommand(codex: CommandRegistrar, state: ExtensionState) {
	codex.addCommand("orchestration", {
		description: "查看编排真相层状态（只读；需 PI_MULTI_AGENT_ORCHESTRATION=1）",
		handler: async (args, ctx) => {
			const action = (args ?? "").trim().toLowerCase();
			// 运行期开关：环境变量改不了已启动的进程，所以开/关必须能就地做
			if (action === "questions") {
				// 只读：用真实数据回答"现在能不能把待答切到日志"
				const port = state.orchestration;
				if (!port) {
					ctx.ui.notify("先开启（/codex orchestration on）再看提问对账。", "warning");
					return;
				}
				const { hydrateQuestions } = await import("../orchestration/question-hydrate.js");
				const result = await hydrateQuestions(port, state.runsDir);
				await state.orchestrationQuestions?.refresh();
				const snapshot = state.orchestrationQuestions?.state();
				const snapshotLine =
					`常驻快照：${snapshot?.source ?? "file"}（${snapshot?.questions.length ?? 0} 条）；` +
					`warnings：${snapshot?.warnings.slice(0, 2).join("；") || "无"}`;
				const head =
					result.source === "journal"
						? `✅ 可以切换：日志与文件完全一致（${result.journal.length} 条提问）`
						: `⛔ 暂不能切换：文件 ${result.file.length} 条 / 日志 ${result.journal.length} 条`;
				ctx.ui.notify(
					[head, snapshotLine, ...result.warnings.slice(0, 5)].join("\n"),
					result.source === "journal" ? "info" : "warning",
				);
				return;
			}
			if (action === "backfill" || action === "backfill --apply") {
				// 回填是"删派生文件"的前置：默认只报告，--apply 才写
				const port = state.orchestration;
				if (!port) {
					ctx.ui.notify("先开启（/codex orchestration on）再回填。", "warning");
					return;
				}
				const { backfillFromReceipts } = await import("../orchestration/backfill.js");
				const apply = action.endsWith("--apply");
				let result;
				try {
					result = await backfillFromReceipts(port, state.runsDir, { apply });
				} catch (error) {
					// 端口只读时折叠读取就会抛：给出可操作提示，而不是把异常抛给用户
					ctx.ui.notify(`回填读不到日志：${error instanceof Error ? error.message : String(error)}`, "error");
					return;
				}
				if (result.errors.length > 0) {
					ctx.ui.notify(`回填出错：${result.errors.slice(0, 3).join("；")}`, "error");
					return;
				}
				// 提问事实也必须能在这里补：hydrate 的告警写的是“先跑 backfill”，而这条命令原来只补派发回执，
				// 于是用户按提示跑了、待答仍切不过去（实测：真实数据剩 1 条缺失，日志永远不被采用）。
				const { backfillQuestions, readFileQuestions, reconcileQuestions } = await import("../orchestration/question-reconcile.js");
				const fileQuestions = readFileQuestions(state.runsDir).questions;
				const before = reconcileQuestions(fileQuestions, await port.journalQuestions());
				const questionBackfill = await backfillQuestions(port, fileQuestions, { apply });
				const questionNote =
					apply && questionBackfill.applied > 0
						? `\n提问事实：已补 ${questionBackfill.applied} 条`
						: before.missing.length + before.staleOpen.length > 0
							? `\n提问事实：待补 ${before.missing.length + before.staleOpen.length} 条（缺 ${before.missing.length} / 丢终态 ${before.staleOpen.length}）`
							: "";
				const orphanNote =
					result.orphans.length > 0
						? `\n⚠ 另有 ${result.orphans.length} 个 run 没有回执（跑一半崩的），回填无从取证——删派生文件前必须先人工确认：${result.orphans.slice(0, 3).join("、")}`
						: "";
				ctx.ui.notify(
					apply
						? `已回填 ${result.applied} 条（跳过 ${result.skipped} 条）${questionNote}${orphanNote}`
						: `待回填 ${result.candidates.length} 条（只报告，未写盘）。确认后执行 /codex orchestration backfill --apply${questionNote}${orphanNote}`,
					result.orphans.length > 0 ? "warning" : "info",
				);
				return;
			}
			if (action === "ack") {
				// 确认当前所有"晚于最近一次记录"的缺口，之后不再提示
				const { addAck, orchestrationRoot: rootOf } = await import("../orchestration/paths.js");
				const { scanUntracked } = await import("../orchestration/reconcile-scan.js");
				const port = state.orchestration;
				if (!port) {
					ctx.ui.notify("先开启（/codex orchestration on）再确认缺口。", "warning");
					return;
				}
				const journal = await port.journalRuns();
				const scan = scanUntracked(state.runsDir, journal);
				const newest = journal.status === "ok" ? Math.max(0, ...journal.runs.map((run) => run.lastAt)) : 0;
				const names = scan.untracked.filter((item) => item.mtime > newest).map((item) => item.name);
				const total = addAck(rootOf(ctx.cwd), names);
				ctx.ui.notify(
					names.length > 0 ? `已确认 ${names.length} 条缺口，累计确认 ${total} 条（日志未改动）` : "没有需要确认的缺口。",
					"info",
				);
				return;
			}
			if (action === "on" || action === "off") {
				const { enableOrchestration, disableOrchestration } = await import("../orchestration/enable.js");
				const result = action === "on" ? await enableOrchestration(state, ctx.cwd) : await disableOrchestration(state);
				ctx.ui.notify(result.message, result.ok ? "info" : "error");
				return;
			}
			if (!state.orchestrationEnabled) {
				ctx.ui.notify(
					"编排真相层未启用。用 `/codex orchestration on` 就地开启（或启动 Pi 前设 PI_MULTI_AGENT_ORCHESTRATION=1）。",
					"info",
				);
				return;
			}
			if (state.orchestrationUnavailable) {
				ctx.ui.notify(`编排真相层不可用：${state.orchestrationUnavailable}`, "error");
				return;
			}
			if (state.orchestrationReadOnly) {
				ctx.ui.notify(`编排真相层只读：${state.orchestrationReadOnly}\n（正在被另一个活进程占用，或日志损坏）`, "warning");
				return;
			}
			// 惰性自愈：不假设 session_start 一定会再发一次（/reload 之后不一定重发），
			// 开关开着却没端口时就地补一次打开。失败会写进 orchestrationUnavailable，
			// 下次进来直接展示原因，不会反复重试。
			if (!state.orchestration && !state.orchestrationUnavailable) {
				const { enableOrchestration } = await import("../orchestration/enable.js");
				const result = await enableOrchestration(state, ctx.cwd);
				if (!result.ok) {
					ctx.ui.notify(result.message, "error");
					return;
				}
			}
			const port = state.orchestration;
			if (!port) {
				ctx.ui.notify(`编排真相层尚未打开：${state.orchestrationUnavailable ?? "未知原因"}`, "warning");
				return;
			}
			try {
				// inspectLive 只为拿调度状态（任务投影的 runs 在 B1 之后不代表派发，计数一律用日志）
				const scheduling = (await port.inspectLive()).scheduling;
				const readOnly = port.readOnly();
				const journal = await port.journalRuns();
				// 计数必须来自**日志**（B1 之后双写只写日志，不建任务；拿 task 投影会永远是 0）
				const journalRuns = journal.status === "ok" ? journal.runs : [];
				const active = journalRuns.filter((run) => run.phase !== "settled");
				const settled = journalRuns.length - active.length;
				const recovery = state.orchestrationRecovery ?? [];
				const interrupted = recovery.filter((decision) => decision.action === "settle-interrupted").length;
				const { scanReceipts, scanUntracked } = await import("../orchestration/reconcile-scan.js");
				const scan = scanReceipts(state.runsDir, journal);
				const { ensureBaseline: baselineOf, orchestrationRoot } = await import("../orchestration/paths.js");
				const { readAck } = await import("../orchestration/paths.js");
				const { readNotRecorded } = await import("../orchestration/reconcile-scan.js");
				const untracked = scanUntracked(state.runsDir, journal, {
					since: baselineOf(orchestrationRoot(ctx.cwd)),
					acked: readAck(orchestrationRoot(ctx.cwd)),
					notRecorded: readNotRecorded(state.runsDir),
				});
				// 判据：晚于"最近一次成功记录"的缺口 = 真丢写；更早的 = 日志开始记录之前的历史 run
				const newest = journal.status === "ok" ? Math.max(0, ...journal.runs.map((run) => run.lastAt)) : 0;
				const stale = { untracked: untracked.untracked.filter((item) => item.mtime > newest) };
				const historic = { untracked: untracked.untracked.filter((item) => item.mtime <= newest) };
				const problems = scan.mismatches.length + stale.untracked.length + (state.orchestrationMirrorFailures ?? 0);

				// 第一段：一句人话结论。体检全绿时不该让人读五行技术字段。
				const head =
					problems === 0
						? `✅ 正常：已记录 ${journalRuns.length} 次派发（运行中 ${active.length}），日志没丢、与回执一致。`
						: `⚠ 有 ${problems} 处异常，逐条见下。`;
				const lines = [
					head,
					`调度：${scheduling}${readOnly ? "（只读，不推进）" : ""}`,
					`存储：${orchestrationRoot(ctx.cwd)}`,
					readOnly ? `只读（${readOnly}）—— 另一个 Pi 正在用同一份日志，这里只看不写` : undefined,
					interrupted > 0 ? `上次退出时有 ${interrupted} 个任务跑到一半，已标记为「中断」，需要你决定是否重派` : undefined,
					...active.slice(0, 10).map((run) => `  ▶ ${run.runId} · ${run.phase}`),
					settled > 0 ? `已终结：${settled}（用 /codex runs 看目录）` : undefined,
					(state.orchestrationMirrorFailures ?? 0) > 0
						? `✖ 有 ${state.orchestrationMirrorFailures} 次终态没写进日志（最后一条：${state.orchestrationMirrorLastError ?? "unknown"}）`
						: undefined,
					scan.mismatches.length > 0 ? `✖ ${scan.mismatches.length} 条「回执与日志结论不一致」` : undefined,
					...scan.mismatches.slice(0, 5).map((item) => `    ${item.runId}：${item.reason}`),
					// 只有"晚于最近一次成功记录"的缺口才算真丢写；更早的是日志开始记录之前的历史 run
					stale.untracked.length > 0
						? `✖ ${stale.untracked.length} 条「磁盘有回执、日志里没有」——发生在日志开始记录之后，说明双写丢了`
						: undefined,
					...stale.untracked.slice(0, 3).map((item) => `    ${item.name}`),
					historic.untracked.length > 0
						? `ℹ ${historic.untracked.length} 条历史缺口（早于最近一次记录，属迁移期，忽略即可）`
						: undefined,
				].filter((line): line is string => line !== undefined);
				ctx.ui.notify(lines.join("\n"), problems === 0 && !readOnly ? "info" : "warning");
			} catch (error) {
				ctx.ui.notify(`读取编排状态失败：${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
