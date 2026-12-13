import type { PermissionsConfig } from "./permissions.js";
import type { HandoffInput } from "./handoff.js";
import type { InjectionPolicy, ResolvedInjection } from "../prompt/injection.js";
import type { Questions } from "../ui/questions.js";
import type { FileMemory } from "../store/memory.js";
import type { ProcessIdentity } from "./sys.js";
import type { RunRecovery } from "../store/runs.js";
import type { ValidationContext, ValidationResult } from "../run/validation.js";
import type { Scheduler, Feedback } from "../run/scheduler.js";
import type { BridgeEvents } from "../bridge/bridge-events.js";
import type { CostLedger, CostVector } from "../store/cost.js";
import type { CostMetrics } from "../store/metrics.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

export type AgentName = "codex" | "qoder";
// Recovery and scheduling share the lease contract without loading the lease service.
export interface Lease {
	id: string;
	owner: ProcessIdentity;
	hostname: string;
	healthy(): boolean;
	launching(): void;
	spawned(pid: number | undefined): void;
	spawnFailed(): void;
	release(): void;
}
export interface SharedLeases {
	acquire(request: { cwd: string; quotaGroup: string; threadKey?: string }): Lease | undefined;
	alive(id: string): boolean | undefined;
	/** 同一仓库上别的进程正在写的租约数：用于把"两个 Pi 各派一个写任务"升级成 worktree/串行（G13）。 */
	countForeignWriters(cwd: string): number;
}
export interface MergeReceipt {
	schemaVersion: 1;
	runId: string;
	patchHash: string;
	verifyCommand: string;
	verifyExitCode: 0;
	mergedAt: string;
	baseCommit: string;
	files: string[];
}
/**
 * 一个 profile = 一个"账户/实例"：
 *   codex 用 `configDir` → CODEX_HOME（不同账户/不同 ~/.codex）
 *   qoder 用 `configDir` → `--config-dir`（同一台机器上多账户互不干扰）
 * 家机只有 codex 就只配一个 profile；公司机可以 codex + 多个 qoder 账户。
 */
export interface AgentProfile {
	/** 历史账户的登录跳过标记；新派发必须先完成登录预检。 */
	loginSkipped?: boolean;
	/** Same credentials share a group; unknown mappings default to one group. */
	quotaGroup?: string;
	agent: AgentName;
	/** 该实例用的二进制（不填则走运行时发现） */
	bin?: string;
	/** codex: CODEX_HOME；qoder: --config-dir */
	configDir?: string;
	model?: string;
	effort?: string;
	label?: string;
	/**
	 * 模型目录：同一个账户（profile）可开多个模型，任务用别名选。
	 * 键是别名（如 deepseek / qwen3.8 / luna），值是真实模型名与默认强度。
	 * 设置后本 profile 只认目录里的名字（strictModels=true 时）。
	 */
	models?: Record<string, ProfileModel>;
	/** 开启后，task.model 不在 models 目录里会报错；默认 false（兼容旧用法） */
	strictModels?: boolean;
	/** 该实例额外的环境变量（如 QODERCN_CONFIG_DIR / QODERCN_PERSONAL_ACCESS_TOKEN） */
	env?: Record<string, string>;
	/**
	 * 上下文窗口（tokens，正整数）。qoder 的 settings.json 里 contextWindow 只在交互会话里生效：
	 * 实测我们用 `-m` 走 headless 时日志是 `context_window=none`，等于没声明——长 brief 有被提前 compact 的风险。
	 * codex 不用设（写 ~/.codex/config.toml 的 model_context_window）。
	 */
	contextWindow?: number;
}

export interface ProfileModel {
	model: string;
	effort?: string;
	label?: string;
	/** 该模型允许的最大并发（不填则跟随账户） */
	maxParallel?: number;
}

/** 多 agent 讨论（discuss 入口）的开关与上限，契约见 docs/specs/SPEC-DISCUSS.md §11。 */
export interface DiscussConfig {
	/** 默认关：显式 true 才开放 discuss 入口；不配置 = 不会有任何讨论派发。 */
	enabled?: boolean;
	/** 参与方上限（默认 4，硬上限 6） */
	maxParticipants?: number;
	/** 轮数（默认 2，上限 3） */
	rounds?: number;
	/** Pi 多久不裁决就由规则聚合接任（秒，默认 600） */
	decideDeadlineSec?: number;
}

export interface AgentsConfig {
	permissions?: PermissionsConfig;
	/** 跨进程仓库锁开关（默认关；开启后同仓库任务串行、且不启用连接池）。 */
	sharedLeases?: boolean;
	profiles?: Record<string, AgentProfile>;
	/** 每个 agent 的默认 profile 名 */
	defaults?: Partial<Record<AgentName, string>>;
	/**
	 * 交互式提问通道（外部 agent 停下来问人、讨论的待裁决）。
	 * 默认 **开**：它没有常驻成本，只有 agent 真的提问时才会写入并提醒；
	 * 关掉它会让 awaiting 退化成"只在回执里写一句"，讨论的待裁决也没法用 alt+a 作答。
	 * 环境变量 `PI_CODEX_QUESTIONS=0/1` 优先于这里（迁移与排障用）。
	 */
	questions?: boolean;
	/**
	 * 报告提交通道（MCP `submit_report`）：默认 **开**——让"报告形状"由函数调用强制，
	 * 而不是靠提示词祈祷。代价是 qoder 侧每次派发多一个极小的 stdio 子进程（用完即退）。
	 * 关掉即回到"散文解析 + 返工"的老路径（也用于排障）。
	 */
	reportTool?: boolean;
	/** 用户设定的选路策略（不指定 agent/profile 时怎么选）；不设则沿用历史默认。见 core/routing.ts */
	routing?: { prefer?: AgentName; rotate?: string[]; note?: string; enforce?: boolean };
	/** 每个 agent 的默认模型档位（/agent model 写入；优先级：任务 > profile > 这里 > 环境变量 > CLI 自身配置） */
	models?: Partial<Record<AgentName, ModelChoice>>;
	/** 兼容旧字段（/agent bin 写这里） */
	codex?: { bin?: string };
	qoder?: { bin?: string };
	discuss?: DiscussConfig;
}

export interface ModelChoice {
	model?: string;
	effort?: string;
	/** 上下文窗口（qoder 专用；不进模型档位优先级链，跟着 profile 走） */
	contextWindow?: number;
}

export interface ReportFile {
	path: string;
	summary: string;
	lines?: [number, number] | null;
}
export interface ReportEvidence {
	path: string;
	lines?: ReportFile["lines"];
	note: string;
}
export interface ReportFirstError {
	path: string;
	line: number | null;
	text: string;
}
export interface ReportCommand {
	cmd: string;
	exit: number | null;
}
export interface ReportRepairs {
	attempts: number;
	lastError: string;
}
export interface AgentReport {
	status?: "completed" | "partial" | "blocked";
	summary?: string;
	report?: string;
	changedFiles?: ReportFile[];
	firstError?: ReportFirstError | null;
	evidence?: ReportEvidence[];
	commands?: ReportCommand[];
	tests?: string;
	blocker?: string;
	nextStep?: string;
	/**
	 * `status` 的来源：`prose` = 我们从散文合成的（不是它声明的）。
	 *
	 * 为什么不塞进 schema：这是**我们的**标注，不是 agent 的字段（schema 校验只看原始 JSON）。
	 * 消费方：回执 `reportIndex.statusSource` → 合并门禁（散文兜底的 completed 不许自动合并）。
	 */
	provenance?: "prose";
}

export interface BoardRow {
	id: string;
	agent: string;
	label: string;
	startedAt: number;
	lastAction: string;
	lastOutputAt: number;
	tools: number;
	/** 档位与账户的展示串，例如 `qoder-be · dmodel · effort high`（空 = 没显式设置） */
	target?: string;
	transport?: RunResult["transport"];
	/** 命中热会话（连接/daemon 复用）：面板用 ⚡ 标出，避免用户以为每次都在冷启动 */
	warm?: boolean;
	/** 这一行正在等人回答（面板用 ❓ 标出；页脚只给总数） */
	waiting?: boolean;
	/** 终态结算：cost 只在传输真回报了用量时存在（缺失 ≠ 0，面板据此决定要不要显示） */
	done?: { status: string; ms: number; cost?: CostVector };
}
export type Status =
	"running" | "orphaned" | "awaiting" | "completed" | "failed" | "timeout" | "aborted" | "skipped" | "stalled" | "capped";

export interface ReportArtifact {
	kind: "report" | "raw-response" | "commands" | "diagnostics";
	path: string;
	mediaType: string;
	bytes: number;
	sha256: string;
	complete: boolean;
}

/** Host evidence about this attempt's report, independent of task acceptance. */
export interface ReportEnvelope {
	schemaVersion: 1;
	status: Status;
	summary: string;
	/** Unicode code points; artifact bytes and presentation weight are separate units. */
	reportChars: number;
	artifacts: ReportArtifact[];
	truncatedFields: string[];
	partial: boolean;
	complete: boolean;
	/**
	 * 正文来自哪里：`json-inlined` = 原文是「过程话 + JSON 信封」，落盘只保留了信封里的 report
	 * （qoder 常见，见 I-089）。缺省 = 原文即正文。
	 */
	prose?: "json-inlined";
}

/** Presentation budgets use weightOf units, independent of artifact bytes/reportChars. */
export interface ReportRenderOptions {
	maxOutputChars?: number;
	minReportChars?: number;
	maxInlineReportChars?: number;
}

/** Presentation envelopes follow input order and are separate from persisted receipts. */
export interface ReportRenderResult {
	text: string;
	envelopes: ReportEnvelope[];
}

export interface UpstreamReport {
	taskId: string;
	runId: string;
	attemptId?: string;
	baseCommit: string;
	summary: string;
	reportRef: string;
	validationRef: string;
}

/** 一条"原文事实"的引用：路径 + 行区间（1-based，闭区间）。 */
export interface FactRef {
	path: string;
	lines?: [number, number];
}

export interface TaskSpec {
	/** Defer text until the first turn settles, so the initial brief stays intact. */
	steer?: string[];
	/** 指定的角色名（roles/*.md）；不填则按自动路由 */
	role?: string;
	inject?: InjectionPolicy;
	/** Internal, disk-validated human answer; never accepted from the tool schema. */
	answer?: { runId: string; revision: number; prompt: string; worktree?: string };
	id?: string;
	needs?: string[];
	upstream?: UpstreamReport[];
	dagManifestRef?: string;
	name?: string;
	task: string;
	acceptance?: string[];
	constraints?: string[];
	files?: string[];
	context?: string;
	handoff?: HandoffInput;
	/**
	 * 事实摘录：由**系统**按行号读取原文并嵌进 brief，主 agent 不能改写。
	 * 为什么需要：派单里最容易错的是"凭记忆复述规范"，而 schema 管不了事实真假。
	 */
	facts?: FactRef[];
	cwd?: string;
	sandbox?: string;
	model?: string;
	effort?: string;
	timeoutSec?: number;
	resume?: string;
	inlineBriefing?: boolean;
	worktree?: boolean;
	/**
	 * 自定义输出契约：给出时**替换** brief 第 7/7.1 节的通用报告格式。
	 * 用途：讨论的参与方要交"立场 JSON"，而通用契约要求 `{status,summary,report,…}`——
	 * 两者同时在场时模型只会听后者（实测：两个参与方都按报告格式回答，立场解析必然失败）。
	 */
	respondWith?: string;
	/**
	 * 派发方注入的临时提示（例：续跑时工作区里有上一轮残留）。**不是调用方契约**，
	 * 只由 `run/brief.ts` 渲染到 brief 里；放这里是为了让 brief 构建（另一个闭包）读得到。
	 */
	leftoverNotes?: string[];
	/** 要求结构化最终答复（默认 true） */
	structured?: boolean;
	/** 只出可执行计划、不改文件（两阶段派发的第一阶段；sandbox 强制 read） */
	planOnly?: boolean;
	agent?: AgentName;
	/** 合并前的验证命令（测试绿灯才允许并入主工作区） */
	verify?: string;
	/** 显式指定 agent 二进制路径 */
	binPath?: string;
	/** profile 名（多账户/多实例）；不填则用该 agent 的默认 profile */
	profile?: string;
	/** 所属后台任务（detach 时由 runBatch 注入，供 /codex log job 聚合查看） */
	jobId?: string;
	/**
	 * 允许**新建**的文件（进 brief §3 白名单）。
	 * 为什么不并进 files：§1 常说"新建 X"，但 files 白名单没 X 时外部 agent 会按"歧义就停"直接退出——
	 * 本仓 2026-12-05 实际踩过一次（白跑一轮，49s + 82k token）。
	 */
	creates?: string[];
	/** 额外的合法写入根（多端/多包开发时 agent 的仓库可能与主 agent 不同） */
	roots?: string[];
	/**
	 * 显式启用的 MCP server 名单（名字来自 `<AGENT_DIR>/mcp.json` 的 mcpServers，未知名字报错）。
	 * 默认 mount=none：不声明就不投递任何 MCP。qoder 按名单过滤后写 per-attempt 快照投递；
	 * codex 没有 --mcp-config——只审计不投递（回执记 capability.granted）。
	 */
	withMcp?: string[];
}

/** steer 后的可见工具活动聚合；applied 不表示外部 agent 服从了指示方向。 */
export interface SteerEffectSummary {
	total: number;
	applied: number;
	noVisibleEffect: number;
	unknown: number;
}

export interface RunAudit {
	permissionExceptions?: string[];
	auditedRoots?: string[];
	unauditedRoots?: string[];
	controlLevel?: "L1" | "L2" | "L3";
	/** 本次派发引用的事实原文摘要（path:lines=sha256），事后可核对引用的是哪一版。 */
	factsDigest?: string[];
	/** app-server 因模型目录不可见而退回服务端默认模型时的原因（空 = 用的就是 profile 指定的模型）。 */
	modelFallback?: string;
	/** 实际跑这次尝试的模型/强度（profile 解析后的值，不是用户请求值）。 */
	modelResolved?: string;
	effortResolved?: string;
	/** 该 agent CLI 的版本（`--version` 首行）。用于回答"这活是哪一版跑的"。 */
	agentVersion?: string;
	/**
	 * 终态事实写编排日志失败的原文（成功/未尝试时为空）。
	 * 为什么要进结果：日志是真相层，它没记下就必须让回执说出来——否则"查日志核对"会得出
	 * "这轮没发生过"的错误结论（评审 2026-12-13：镜像以前吞错，只在内存计数里可见）。
	 */
	journalFailure?: string;
	/** 终态事实已确认写入编排日志（成功时置位；未尝试时保持 undefined——两者必须可区分）。 */
	journalRecorded?: boolean;
	/** `fallback` = app-server 没拉到模型目录（网络/代理/版本），此时模型名不一定被服务端接受。 */
	modelCatalog?: "ok" | "fallback";
	nativeInventory?: "enumerated" | "unknown";
	/** 任务显式授予的 MCP 能力（withMcp 名单）。codex 侧只记录不投递，回答「当时到底给没给」。 */
	capability?: { granted?: string[] };
}

export interface RunResult extends RunAudit {
	/** Optional so single-attempt runs retain their serialized shape. */
	turns?: number;
	handoffId?: string;
	reportRepairs?: ReportRepairs;
	injected?: ResolvedInjection;
	transport?: "sdk-qoder" | "app-server";
	transportFallback?: string;
	/** 复用已存在的常驻连接（true=暖启动；false/缺省=本次新建连接或非池化传输） */
	warm?: boolean;
	/** 本次新建连接时的握手耗时；复用命中时为首次握手成本（用于证明"第二次没重付"） */
	handshakeMs?: number;
	loginSkipped?: boolean;
	/** 取消原因（abort/timeout/user/sigterm）。终态仍是 aborted，回执映射成 cancelled。 */
	cancelReason?: string;
	/** 本轮插话结局（applied/dropped）。≤50 条，超出由 session 折叠成汇总。 */
	steering?: import("./steering.js").SteeringReceiptEntry[];
	integrity?: ReportEnvelope;
	questionId?: string;
	questionRevision?: number;
	validation?: ValidationResult;
	validationRef?: string;
	reportRef?: string;
	taskId?: string;
	blockedBy?: string[];
	dagManifestRef?: string;
	admissionCode?: string;
	retryable?: boolean;
	feedback?: Feedback;
	attemptId?: string;
	cost?: CostVector;
	bridgeError?: string;
	id: string;
	name: string;
	status: Status;
	threadId?: string;
	exitCode: number | null;
	durationMs: number;
	usage: { input: number; cached: number; output: number; reasoning: number };
	commands: { command: string; exitCode: number | null }[];
	messages: string[];
	lastMessage: string;
	error?: string;
	runDir: string;
	truncated: boolean;
	/** 隔离 worktree 路径（并行写任务） */
	worktree?: string;
	/** 相对主工作区的补丁文件 */
	patchPath?: string;
	/** 补丁的 diffstat */
	patchStat?: string;
	/** 派发时的 HEAD（worktree 就是基于它建的）。回执带上它，才回答得了"我改的是哪个基线"。 */
	baselineCommit?: string;
	/** 哪个外部 agent 干的活 */
	agent?: AgentName;
	/** 实际使用的账户（profile）名：额度冷却、审计、排错都按它定位 */
	profile?: string;
	/** qoder 的计费单位（credits） */
	credits?: number;
	/** 结构化最终答复（agent → Pi 的契约；解析失败则 undefined，退回散文） */
	structured?: AgentReport;
	/** 跑了几次（传输层失败会自动重试一次） */
	attempts?: number;
	/**
	 * 到上游单次会话上限后的「续跑同一 thread」次数。
	 * 与传输层的 automaticRetries 分开记：后者是"传输挂了重新派发"，前者是"接上次进度继续"，
	 * 混在一起会让回执无法回答"它到底重做了多少工作"。
	 */
	continuations?: number;
	/** 非正常收尾：续跑失败、自动多轮预算耗尽，或跨 attempt 无进展。 */
	endReason?: "upstream-ceiling" | "idle-stalled" | "no-progress" | "turn-limit";
	/**
	 * 续跑撞 daemon `already open` 后改用了新会话（上下文丢了，产物还在）。
	 * 原先只写进 meta.json 的 `sessionRecovered`，回执里没有任何痕迹。
	 */
	sessionRecovered?: "already-open";
	/** 审批请求留痕：每次 canUseTool / 服务端审批请求的固定 allow 响应汇聚于此。 */
	approvalDecisions?: import("./approval-policy.js").ApprovalDecisionEntry[];
}

export interface Job {
	id: string;
	label: string;
	status: "orphaned" | "running" | "done" | "failed" | "awaiting";
	startedAt: number;
	finishedAt?: number;
	/** 终态原因（失败/取消/中断）：保证"失败的作业也有话说"，而不是只留一个 status */
	reason?: string;
	results: RunResult[];
	runDirs?: string[];
	/** 任务发起时的工作目录：footer 与 /codex jobs 用它区分「本目录」和「别的目录」 */
	cwd?: string;
	ownerPid?: number;
	ownerStart?: string;
	hostname?: string;
	/** 取消后台任务（AbortController.abort） */
	abort?: () => void;
}

export interface ArgvCfg {
	cwd: string;
	sandboxKey: string;
	sandboxMode: string;
	resumeThread?: string;
	model?: string;
	effort?: string;
	/** qoder: --context-window（正整数；`1m` 会被拒） */
	contextWindow?: number;
	runDir: string;
	prompt: string;
	worktree: boolean;
	configDir?: string;
	/** codex exec fork：从一个既有会话在新 cwd 里分叉（resume 不接受 -C） */
	forkFrom?: string;
	/** 只出计划的 run：resume 也必须能带只读沙箱，所以要转 fork */
	planOnly?: boolean;
	/** 额外的合法写入根（多端/多包开发：agent 自己的仓库与主 agent 不同时显式声明） */
	roots?: string[];
	/** codex --output-schema */
	outputSchema?: string;
}

export interface SpawnArgs {
	/** app-server 因模型目录不可见而退回默认模型时回调（用于回执留痕）。 */
	onModelFallback?: (reason: string) => void;
	lease?: Lease;
	questionTask?: TaskSpec;
	questionWorktree?: string;
	validation?: ValidationContext;
	reportOnly?: boolean;
	trackAdmission?: boolean;
	batchId?: string;
	prompt: string;
	cwd: string;
	runDir: string;
	timeoutMs: number;
	label: string;
	sandboxLabel: string;
	planOnly?: boolean;
	agent: AgentName;
	/** 合并前要跑的验证命令（进 settled 日志与回执 evidence.verify） */
	verify?: string;
	/** 调用方显式指定二进制（Pi 自己探测后传进来） */
	binPath?: string;
	/** qoder: --config-dir；codex: 弄成 CODEX_HOME 环境变量 */
	configDir?: string;
	/** profile 附加环境变量 */
	envExtra?: Record<string, string>;
	/** 这次用的是哪个 profile（记进 meta） */
	profileName?: string;
	/** 实际解析出的模型档位（没设就是空，供页脚/看板显示「CLI 默认」） */
	modelSpec?: ModelChoice;
	/** 所属后台任务 id（detach） */
	jobId?: string;
	/** 取消信号：外部 abort 后走 SIGTERM → 宽限 → SIGKILL（见 bridge/agent-spawn） */
	signal?: AbortSignal;
	/** codex --output-schema：结构化最终答复的 JSON Schema 文件 */
	outputSchema?: string;
	onProgress?: (text: string) => void;
}
export interface PrepOk {
	cwd: string;
	sandboxKey: string;
	planOnly: boolean;
	runId: string;
	runDir: string;
	/** DAG task identity used by the message relay; ordinary runs leave it unset. */
	taskId?: string;
	name: string;
	resumeThread?: string;
	/** resume 的 cwd 与本次不一致时用 codex exec fork 分叉（不报错，省一次 Pi 往返） */
	forkFrom?: string;
	/** 人可读的补丁说明（比如"已 fork"） */
	note?: string;
	/** 派发瞬间的 HEAD：非 git 目录为空 */
	baseline?: string;
}

/** 讨论的展示进度（只放面板要用的字段；真值在磁盘 manifest 里）。 */
export interface DiscussionProgress {
	runId: string;
	round: number;
	maxRounds: number;
	state: "round" | "awaiting-decision" | "decided" | "blocked";
	agree: number;
	total: number;
	/** 每方一行：`codex-be 实现 同意 ▸ #12,#15` */
	lines: string[];
	/** 待人定的岔路（面板用 ! 前缀） */
	undecided?: string;
	/** 已裁决后的一行结论，用于收起态 */
	headline?: string;
}

export interface BoardState {
	boardRows: Map<string, BoardRow>;
	/** run 产物根（与 state.runsDir 同源）；缺省时才回落到 core/config 的 RUNS_DIR。 */
	runsDir?: string;
	boardTimer?: NodeJS.Timeout;
	/**
	 * 跟随（`/codex watch` / `alt+w`）正在占用底部那块 widget 时为 true。
	 * 面板与跟随共用同一个 widget key，两边同时写会互相覆盖——表现就是"底部信息在跳"。
	 */
	following?: string;
	/** 活跃讨论：由 run/discussion.ts 写入，面板与页脚只读 */
	discussions?: Map<string, DiscussionProgress>;
}
export interface Board {
	boardDraw(): void;
	boardFlush(): void;
	boardAdd(id: string, agent: AgentName, label: string, target?: string, transport?: RunResult["transport"]): void;
	boardAction(id: string, text: string, tools?: number, lastOutputAt?: number): void;
	boardDone(id: string, status: string, ms: number, cost?: import("../store/cost.js").CostVector): void;
}
export interface ExtensionState extends BoardState {
	/**
	 * 编排真相层端口（B0.5）。**由装配根惰性注入**：开关关时永远是 undefined，
	 * 入口也不会 import port.js（它静态依赖 pi-durable，装不上会让整个扩展加载失败）。
	 */
	orchestration?: import("../orchestration/port.js").OrchestrationPort;
	/** 开关是否打开（`PI_MULTI_AGENT_ORCHESTRATION=1`）。只读展示用。 */
	orchestrationEnabled?: boolean;
	/** 打开失败的原因（依赖缺失 / 存储不可用）。命令据此提示，而不是静默。 */
	orchestrationUnavailable?: string;
	/** 打开端口时用的 cwd（存储根由它算出来）。自愈必须复用它，否则会算出第二套日志根。 */
	orchestrationCwd?: string;
	/** 只读原因（存储被别的活进程占用 / 日志损坏）。只读时端口仍在，命令可展示。 */
	orchestrationReadOnly?: string;
	/** 双写失败计数（B1b）。失败必须可见：静默失败等于日志里悄悄少一条事实。 */
	orchestrationMirrorFailures?: number;
	orchestrationMirrorLastError?: string;
	/** 最近 N 条失败（带 runId）：计数与 lastError 不配对时靠它定位是哪几条。 */
	orchestrationMirrorRecent?: readonly { runId: string; error: string; at: number }[];
	/** 在飞的镜像写（有界由调用方控制：mirror 里每写一次登记一次，落定即删）。 */
	orchestrationPending?: Set<Promise<unknown>>;
	/** 启动时 recover() 的决策（要留痕：判定结果不能只活在内存里一拍就没了）。 */
	orchestrationRecovery?: readonly import("../orchestration/port.js").RecoveryDecision[];
	appServerPool?: import("../bridge/app-server-pool.js").AppServerPool;
	liveSessions?: import("../bridge/live-sessions.js").LiveSessions;
	metrics?: CostMetrics;
	memory?: FileMemory;
	leases?: SharedLeases;
	runRecovery?: RunRecovery;
	questions?: Questions;
	/** 生命周期事件总线：Quality/Visibility 订阅它，而不是被 orchestrator import */
	lifecycle?: import("./lifecycle-bus.js").LifecycleEventBus;
	/**
	 * run 产物根目录。由装配根注入（测试传临时目录），业务层不再直接读模块常量——
	 * 两者不一致时 questions 与 orchestrator 会写到不同根，finish() 因 .questions.lock
	 * 的父目录不存在而失败（实测 3 个用例红）。
	 */
	runsDir: string;
	delegations: number;
	lastCtx?: ExtensionContext;
	uiCtx?: ExtensionContext;
	jobs: Map<string, Job>;
	/** 由 agent-status 注册：让 footer 立刻重画一次（作业终态等"无工具事件"的时刻需要） */
	refreshAgentStatus?: (ctx: unknown) => void;
	board: Board;
	scheduler?: Scheduler;
	bridgeEvents?: BridgeEvents;
	costs: CostLedger;
	reset(): void;
}
