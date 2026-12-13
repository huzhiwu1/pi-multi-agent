/**
 * run 是否还活着——三态判定，**纯函数**（IO 在下面单独一层）。
 *
 * 为什么单独成模块：`store/runs.ts` 的判活直接决定"要不要删目录"，误判不可逆。
 * 把判据从 IO 里拆出来，才能对 7 条规则的**所有组合**做穷举用例；混在读写 meta/attempt 的
 * 函数里就只能测到"顺手能造出来的那几种"。
 *
 * 口径（docs/SPEC-RUN-STATE.md §3）：`unknown` **不等于死**。今天"判死就回写 orphaned"
 * 的做法要废掉——unknown 只是"没有证据证明它活着，也没有证据证明它结束了"，
 * 清理必须让路（宁可留垃圾，不可误删）。
 *
 * **当前状态**：模块已就绪并有 13 条用例，但**尚未接入 `store/runs.ts`**。
 * 原因见 docs/SPEC-RUN-STATE.md §5.3：接入必须同时改"判死回写"的行为与 4 条恢复用例，
 * 半接入会让"unknown 不再回写 → meta 停留 running"变成用户可见的僵尸（评审 F9）。
 * 落地顺序：先补 attempt.json 的 jobId，再一次性接判活 + 投影 + 清理保护。
 *
 * 三处真源各管一段，互不重叠：
 * - `attempt.json`：运行期（ownerPid/startedAt/status）
 * - 编排日志 settled：终态与归属（status/jobId/cwd/worktree…）
 * - 在场标记：跨进程（别的 Pi 会话是否还在写这个仓库）
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { hostname } from "node:os";
import { basename, join } from "node:path";
import { agentDir } from "../core/config.js";
import { foldJournalPartial, type JournalRun } from "../orchestration/journal.js";
import { readAllJournalRootsSync } from "../orchestration/journal-days.js";
import { foreignWriters } from "../run/presence.js";
import { processAlive } from "../core/sys.js";
import type { Job } from "../core/types.js";

export type LiveState = "alive" | "terminal" | "unknown";

export interface LivenessVerdict {
	state: LiveState;
	/** 为什么是这个结论（写进日志/UI，事后能复核判据，而不是只能看到结论）。 */
	reason: string;
}

/** 判活输入：全部可缺省。"缺"本身是信息（→ unknown），不许当成"死"。 */
export interface LivenessInput {
	/** 记录来源主机；与 `host` 不同时**不许**用本机 pid 判活（PID 会跨机复用）。 */
	hostname?: string;
	/** 本机名（判据基准）。 */
	host?: string;
	attempt?: { status?: string; ownerPid?: number };
	/**
	 * 日志里的该 run。
	 *
	 * `phase === "settled"` **不等于**"现在没有活着的尝试"：settled 是粘性的
	 * （`journal.ts` 里重派的 intent 只增计数、不改 phase）。重派后又开跑的 run 仍是 settled，
	 * 于是单看 phase 会把**活 run 判成 terminal** → 被清理删掉（评审 A 的 F1，可达路径）。
	 * 判据必须同时看计数：`intents > settlings` = 结算之后又开了一轮。
	 */
	journal?: { phase?: string; intents?: number; settlings?: number; launchedPid?: number };
	/** 作业快照（detach 的批）。 */
	job?: { status?: Job["status"]; ownerPid?: number };
	/** 该 run 目录有未过期的在场标记（别的进程仍在写这个仓库）。 */
	presence?: boolean;
}

/**
 * 7 条判据，顺序即优先级（spec §3）。任何一条命中就返回，不做"综合打分"——
 * 打分会让"为什么删了它"无法解释。
 */
export function judgeLiveness(
	input: LivenessInput,
	// processAlive 返回 boolean | undefined（identity 不可验证时为 undefined）。判活时把它们同等看待：
	// "说不清"就是"说不清"，不能因为返回 undefined 就当成活着（否则误删保护恒真）。
	alive: (pid?: number) => boolean | undefined = processAlive,
): LivenessVerdict {
	// 异机记录：`ownerPid` 是**另一台机器**上的 pid，本机探测到"活着"纯属 PID 复用。
	// 今天 runs.ts:118 有 hostname 闸（异机 → undefined），新算法必须继承，否则 A 机的死 run
	// 在 B 机永远显示"在跑"，既占配额又挡清理。
	const sameHost = !input.hostname || !input.host || input.hostname === input.host;
	const attemptRunning = input.attempt?.status === "running";
	// 规则 1：attempt 说在跑，且它的 owner 进程还活着 —— 最直接的证据
	if (sameHost && attemptRunning && alive(input.attempt?.ownerPid) === true)
		return { state: "alive", reason: "attempt.running+owner-alive" };
	// 规则 2 不单独返回：owner 死了不代表 run 死了（子 CLI 可能还活着），交给 3/4 继续看
	// 规则 3：作业级证据（detach 批）
	// 作业快照说在跑：pid 缺失时**按活处理**（与旧 `jobRunning()` 同口径——快照本身就是证据，
	// 缺 pid 只说明是老版本写的）。有 pid 才做进程核对，避免快照过期却 pid 复用造成的"假死"。
	if (sameHost && input.job?.status === "running" && (input.job.ownerPid === undefined || alive(input.job.ownerPid) === true))
		return { state: "alive", reason: "job.running" };
	// 规则 4：跨进程证据
	if (input.presence) return { state: "alive", reason: "presence-marker" };
	// 规则 2（F2 补上数据源）：子 CLI 还活着 —— Pi 死了但孩子还在跑
	if (sameHost && alive(input.journal?.launchedPid) === true) return { state: "alive", reason: "child-cli-alive" };
	// 规则 5：终态是事实——但**只在没有新一轮尝试时**成立（见 LivenessInput.journal 的注释）
	const journal = input.journal;
	const resettled = (journal?.intents ?? 0) > (journal?.settlings ?? 0);
	if (journal?.phase === "settled" && !resettled) return { state: "terminal", reason: "journal.settled" };
	// 规则 6：attempt 自己说结束了
	if (input.attempt?.status === "done") return { state: "terminal", reason: "attempt.done" };
	// 规则 7：什么都没说 —— 既不能判活也不能判死
	return { state: "unknown", reason: "no-evidence" };
}

/**
 * 一次折叠整个日志：恢复/清理都是"扫全量"，别按 run 反复折叠。
 *
 * 两个必需的性质（评审 F8）：
 * 1. **扫全部 owner 根 + 全部日期根**：日志按 `<agentDir>/orchestration/<ownerSlug>/<日期>/` 分根，
 *    拿 runId 无法反查根；只有全量合并才能让"昨天那个会话的 run"仍然可定位。
 * 2. **部分折叠**：一条坏链不许抹掉全部历史（`foldJournalPartial`），坏的 runId 单独报出来。
 */
export function loadJournalRuns(): Map<string, JournalRun> {
	const { runs } = foldJournalPartial(readAllJournalRootsSync(join(agentDir(), "orchestration")));
	const map = new Map<string, JournalRun>();
	for (const run of runs) if (run.runId) map.set(run.runId, run);
	return map;
}

/** 坏链清单：调用方要在 UI 明示"这几条历史读不出来"，而不是假装它们不存在。 */
export function brokenJournalRunIds(): string[] {
	return foldJournalPartial(readAllJournalRootsSync(join(agentDir(), "orchestration"))).brokenRunIds;
}

/**
 * IO 层：把磁盘事实读成 `LivenessInput`。
 *
 * 读不到就留空（→ unknown）。**不猜、不回读 meta.json**：meta 正在退役，
 * 让它继续参与判活等于把"要删的东西"当成判据。
 */
/**
 * 按 runId 找在场标记（跨所有 repoHash 目录，按文件名后缀 `<pid>-<runId>.json`）。
 *
 * 为什么不能只按 cwd 查：未结算的 run 在日志里没有 cwd（cwd 只在 settled payload 里），
 * 而"判活"恰恰要在它还没结算时判断。所以退一步按 runId 匹配——标记文件名里就带 runId。
 * 返回未过期的标记文件相对路径（供 cleanup.jsonl 的 presenceKeys 快照留痕）。
 */
export function presenceKeysFor(runId: string): string[] {
	try {
		const root = join(agentDir(), "active-writers");
		const keys: string[] = [];
		for (const scope of readdirSync(root)) {
			for (const name of readdirSync(join(root, scope))) {
				if (!name.endsWith(`-${runId}.json`)) continue;
				try {
					const record = JSON.parse(readFileSync(join(root, scope, name), "utf8")) as { at?: number };
					// 过期标记不算：进程被 kill -9 后不会留尸体
					if (typeof record.at === "number" && Date.now() - record.at <= 600_000) keys.push(`${scope}/${name}`);
				} catch {
					continue;
				}
			}
		}
		return keys;
	} catch {
		return [];
	}
}

function hasPresenceFor(runId: string): boolean {
	return presenceKeysFor(runId).length > 0;
}

export function readLiveness(
	runDir: string,
	jobs?: Map<string, Job>,
	journalRuns = loadJournalRuns(),
	/** 内存里没有该作业时，从磁盘快照查它的状态（Pi 重启后的场景）。 */
	jobFromDisk?: (jobId: string) => { status?: Job["status"]; ownerPid?: number } | undefined,
): LivenessVerdict {
	const id = basename(runDir);
	let attempt: { status?: string; ownerPid?: number; jobId?: string } | undefined;
	try {
		const parsed = JSON.parse(readFileSync(join(runDir, "attempt.json"), "utf8")) as {
			status?: string;
			ownerPid?: number;
			jobId?: string;
		};
		attempt = parsed && typeof parsed === "object" ? parsed : undefined;
	} catch {
		attempt = undefined;
	}
	const journal = journalRuns.get(id);
	const fromMemory = jobs ? [...jobs.values()].find((item) => item.results?.some((result) => result.runDir === runDir)) : undefined;
	// jobId 的三处来源按可靠性排序：日志（终态）→ attempt.json（派发期就写了）→ 内存作业（按 runDir 反查）
	const jobId = journal?.jobId ?? attempt?.jobId ?? fromMemory?.id;
	const job = fromMemory ?? (jobId && jobFromDisk ? ({ ...jobFromDisk(jobId) } as Job) : undefined);
	// 在场标记的作用域是**仓库根**（`run/presence.ts` 用 repositoryKey(cwd) 分目录），
	// 而不是 run 目录——`~/.pi/agent/codex-runs/<id>` 根本不是 git 仓库，
	// 传它会给 `repositoryKey` 一个非仓库路径，结果 `foreignWriters` 恒 0、（评审指出）规则 4 永不触发。
	const repoRoot = journal?.cwd;
	return judgeLiveness({
		hostname: journal?.hostname,
		host: hostname(),
		attempt,
		// 必须全量传：只传 phase 会丢掉 intents/settlings（settled 粘性判据 F1）
		// 与 launchedPid（子 CLI 存活判据 F2），等于把两条判据静默关掉。
		journal: journal
			? { phase: journal.phase, intents: journal.intents, settlings: journal.settlings, launchedPid: journal.launchedPid }
			: undefined,
		job: job ? { status: job.status, ownerPid: job.ownerPid } : undefined,
		presence: hasPresenceFor(id) || (!!repoRoot && existsSync(repoRoot) && foreignWriters(repoRoot) > 0),
	});
}
