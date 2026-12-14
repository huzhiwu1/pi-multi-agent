import { join } from "node:path";
import { homedir } from "node:os";
import { readFileSync, writeFileSync, rmSync } from "node:fs";

/**
 * 代理目录**每次调用都重读环境**，不冻结成模块常量。
 *
 * 为什么（踩过三次）：ESM 的 import 先于模块顶层语句执行，测试里 `process.env.PI_AGENT_DIR = tmp`
 * 写在 import 之后——如果这里在 import 时就把路径算死，测试会读到**真实** ~/.pi/agent。
 * 表现是：本机真实配置有内容时用例红、干净 CI 绿，且三方 agent 各自复现不同结论。
 */
export function agentDir(): string {
	return process.env.PI_AGENT_DIR || join(homedir(), ".pi/agent");
}
/** 兼容既有引用的常量形式：值为启动时快照，**新代码请用 agentDir()**。 */
export const AGENT_DIR = agentDir();
/**
 * run 目录。**测试必须显式指定**：漏设就会把 fixture 写进用户的真实数据目录。
 *
 * 实测代价：近 6 小时 200 个 run 里 127 个是测试产生的假 run（`question-*`、
 * `ask-me-something`、`legacy-blocked-task`），占 21MB，还会污染 `/codex runs`
 * 与待答列表。根因是模块级常量在 import 时就把路径定死——测试里事后设 env 已经太晚。
 *
 * 闸门放在这里而不是各测试文件：一处失效就等于全部失效，还不如直接报错。
 */
if (process.env.NODE_TEST_CONTEXT && !process.env.PI_CODEX_RUNS_DIR) {
	throw new Error(
		"测试必须设置 PI_CODEX_RUNS_DIR（用 `pnpm test` / `node scripts/test.mjs`，它们会指向临时目录；" +
			"不要直接 node --test —— 那会把 fixture 写进 ~/.pi/agent/codex-runs）",
	);
}
export const RUNS_DIR = process.env.PI_CODEX_RUNS_DIR || join(AGENT_DIR, "codex-runs");
export const WORKTREE_DIR = process.env.PI_CODEX_WORKTREE_DIR || join(AGENT_DIR, "codex-worktrees");
export function agentsFile(): string {
	return join(agentDir(), "agents.json");
}
/** 同 AGENT_DIR：常量是启动快照，新代码用 agentsFile()。 */
export const AGENTS_FILE = agentsFile();
/** qoder 的默认档位：Qwen3.8-Flash（1M 上下文模型）+ high 推理强度。
 *  实测（本机 2026-12-05）：`-m Qwen3.8-Flash --reasoning-effort high` 生效，
 *  极简问答 1.47 credits（对照 Auto 为 0.67），modelUsage key 变成 `qfmodel`。
 *  注意 `--context-window` 只收正整数（`1m` 会报 "Must be a positive integer"），
 *  1M 是模型自带的，不用显式传。 */
/** codex 默认模型 / 推理强度：**空字符串 = 不加 -m / -c**，完全沿用 ~/.codex/config.toml（默认行为不变）。
 *  想固定档位就 export PI_CODEX_MODEL=gpt-6-luna PI_CODEX_EFFORT=medium。
 *  任务级 model/effort 参数仍然优先于这里的默认值。 */
export const CODEX_MODEL = process.env.PI_CODEX_MODEL || "";
export const CODEX_EFFORT = process.env.PI_CODEX_EFFORT || "";

// 默认空 = 不传 -m，沿用 qoder 自己的 settings.json（model.name / preferences.contextWindow）
// 想显式锁定就用 /agent model qoder <model> [effort] 或 PI_QODER_MODEL；
// 注意 --list-models 里实际可用的名字形如 DeepSeek-Flash / Qwen3.8-Flash，写错 CLI 会静默回退 auto。
export const QODER_MODEL = process.env.PI_QODER_MODEL || "";
export const QODER_EFFORT = process.env.PI_QODER_EFFORT || "";

export const num = (v: string | undefined, d: number) => {
	const n = Number(v);
	return Number.isFinite(n) && n > 0 ? n : d;
};

/**
 * 并行上限默认 8，可用 PI_CODEX_MAX_PARALLEL 调低。
 *
 * **实测结论（2026-12-07）**：百炼 Token Plan 商品页写「可同时支持 2–3 个 Agent 并发」，
 * 但在 Essential 档实测 12 个并发请求（长输出）全部 200，单请求延迟 3.4–5.8s（单发 3.6s），
 * **没有排队、没有 429**。所以那不是硬限流，而是产品定位/软性建议，不该拿来压本地并行度。
 * 真正的节流是 TPM/RPM（模型页 TPM 1,200,000 动态限流），不是「agent 个数」。
 */
/**
 * 会话级并发上限：这个 Pi 会话最多同时调用几个外部 agent。
 *
 * 默认 4 而不是 8：每个 agent 都在跑自己的模型循环，并发越多，
 * 单任务质量越容易漂（同仓库多任务时尤甚）。要更多请显式 `/agent parallel N`。
 */
export const DEFAULT_MAX_PARALLEL = 4;
let maxParallel = Math.max(1, Math.min(16, num(process.env.PI_CODEX_MAX_PARALLEL, DEFAULT_MAX_PARALLEL)));
/** 会话级并发上限（本进程内生效，重启回到默认）。 */
export const getMaxParallel = () => maxParallel;
export const setMaxParallel = (value: number) => {
	maxParallel = Math.max(1, Math.min(16, Math.floor(value)));
	return maxParallel;
};
/** @deprecated 用 getMaxParallel()：这个值现在会在运行期变化。 */
export const MAX_PARALLEL = maxParallel;
/** 派发上限的默认值：环境变量优先，其次 8 */
export const DEFAULT_MAX_DELEGATIONS = num(process.env.PI_CODEX_MAX_DELEGATIONS, 8);
/** /codex budget 的持久化文件：每次调用都重读代理目录，避免导入时冻结测试或重载前的路径。 */
export function budgetFile(): string {
	return join(agentDir(), "codex-budget.json");
}

/**
 * 读取持久化的派发上限。
 *
 * 背景（2026-12-07 实测）：`/codex budget 40` 提示成功，但 `delegate` 仍然按 8 拦截。
 * 根因是上限只存在模块变量里，扩展重新加载（/reload、重连、bundle 重新实例化）后
 * 回落到环境变量默认值，用户看到「已提高」却依旧被拦。这里改成读文件兜底。
 */
function readPersistedBudget(): number | null {
	try {
		const parsed = JSON.parse(readFileSync(budgetFile(), "utf8")) as { maxDelegations?: number };
		const n = Number(parsed.maxDelegations);
		return Number.isFinite(n) && n > 0 ? n : null;
	} catch {
		return null;
	}
}

// 仅记录本会话显式设置的上限；未设置时每次读取都回到磁盘，导入模块不触盘。
let sessionMaxDelegations: number | null = null;

/**
 * 当前派发上限。显式设置优先；否则在调用时读取持久化文件，缺失或损坏时回落默认值。
 * 写盘失败仍由会话内设置兜底，保持 `/codex budget` 当次生效的既有语义。
 */
export const getMaxDelegations = (): number => sessionMaxDelegations ?? readPersistedBudget() ?? DEFAULT_MAX_DELEGATIONS;
export const DEFAULT_TIMEOUT_SEC = num(process.env.PI_CODEX_TIMEOUT_SEC, 900);
/**
 * qoder 侧**上游**实测约 800s 被 SIGTERM（exitCode 143，报告只剩前半份），留 20s 余量。
 *
 * 注意语义：这不是"我们认为任务该跑多久"，而是"上游每一次会话活不过 13 分钟"。
 * 所以正确的做法不是把上限调大（调大只会拿到 exitCode 143），而是到点后**续跑同一 thread**
 * （见 docs/PLAN-AGENT-THROUGHPUT.md W2）：每 13 分钟换一口气，但接着上次的进度干。
 */
export const QODER_MAX_SEC = num(process.env.PI_QODER_MAX_SEC, 780);

/**
 * 续跑次数兜底（默认 30 ≈ 6.5 小时）。
 *
 * 为什么从 6 提到 30：真正的停止信号已经有三条更硬的——已交报告 / 无新工具调用（no-progress）/
 * 跨 attempt 空闲（idle-stalled）。次数上限只是防跑飞的兜底，设得太低会**误杀在干活的 agent**
 * （实测一次重构 40 分钟仍在稳定产出，6 次刚好卡在边界）。兜底就该宽，判据才该严。
 */
export const AGENT_MAX_CONTINUATIONS = readAgentMaxContinuations();

/**
 * 实时读续跑上限。为什么与上面的 const 并存：上限是**每次续跑判定时**都要问的闸门，
 * 测试要能用 env 压成 1 验证"到上限就停"；const 在模块加载时定格，env 后改就看不见了。
 */
export function readAgentMaxContinuations(): number {
	const raw = Number(process.env.PI_AGENT_MAX_CONTINUATIONS ?? 30);
	return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 30;
}

/**
 * 同一 thread 被另一个活跃 run 持有时，最多排队等多久（默认 30s，0 = 不排队直接失败）。
 *
 * 为什么需要一个上限而不是"一直等"：持有者可能是一具假活进程（pid 被复用），
 * 无限等待会把一次派发挂死；而有界等待能把"对方其实马上就收工"的常见情况救回来
 * （实测：续跑撞上刚超时的那一轮，等 1~3s 就成功，比直接换新会话省掉一次完整重读 brief）。
 */
export function readThreadLeaseWaitMs(): number {
	const raw = Number(process.env.PI_MULTI_AGENT_THREAD_LEASE_WAIT_MS ?? 30_000);
	return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 30_000;
}

export const AGENT_MAX_TURNS = readAgentMaxTurns();

/**
 * 自动多轮默认关闭（1 = 只跑首轮）。运行期读取让每次会话边界都看到最新 env；
 * 首轮始终存在，所以 0、负数与非数字都回落到 1，而不是造出“零次派发”的 run。
 */
export function readAgentMaxTurns(): number {
	const raw = Number(process.env.PI_AGENT_MAX_TURNS ?? 1);
	return Number.isFinite(raw) && raw >= 1 ? Math.floor(raw) : 1;
}

/**
 * 真·卡死判据：多久**没有任何事件**才算卡住（默认 30 分钟）。
 *
 * 为什么用"无事件时长"而不是总时长：总时长会被"任务本来就大"误伤——mount 那种任务
 * 跑 41 分钟一直在出事件，按总时长判就是冤杀（实测两次 780s 超时，每次都要重新读上下文）。
 * 0 = 关闭该判定（只剩上游上限）。
 */
export const AGENT_IDLE_TIMEOUT_SEC = (() => {
	const raw = Number(process.env.PI_AGENT_IDLE_TIMEOUT_SEC ?? 1800);
	return Number.isFinite(raw) && raw >= 0 ? raw : 1800;
})();
export const BRIEF_CHARS = num(process.env.PI_CODEX_BRIEF_CHARS, 8000);
/** 单次回传给 Pi 的报告预算。目标是 Pi 侧看到的报告不被腰斩：实测中文结构化报告 4.7k 字符，
 * 加上头部/命令/多任务分摊，默认 8000 才能完整送达；仍可用 PI_CODEX_OUTPUT_CHARS 调大。 */
export const OUTPUT_CHARS = num(process.env.PI_CODEX_OUTPUT_CHARS, 8000);

function reportBudget(environmentName: string, defaultValue: number): number {
	const configuredValue = process.env[environmentName];
	if (configuredValue === undefined) return defaultValue;
	const budget = Number(configuredValue);
	if (!Number.isSafeInteger(budget) || budget <= 0) {
		throw new RangeError(`${environmentName} must be a positive safe integer`);
	}
	return budget;
}

/** Weighted units reserved for each report; read once when the module loads. */
export const MIN_REPORT_CHARS = reportBudget("PI_CODEX_MIN_REPORT_CHARS", 10000);
/** Weighted units allowed for inline report presentation across a batch. */
export const MAX_INLINE_REPORT_CHARS = reportBudget("PI_CODEX_MAX_INLINE_REPORT_CHARS", 32000);
if (MIN_REPORT_CHARS > MAX_INLINE_REPORT_CHARS) {
	throw new RangeError("PI_CODEX_MIN_REPORT_CHARS must not exceed PI_CODEX_MAX_INLINE_REPORT_CHARS");
}

// 历史保留：原来 20 条太短——用户 resume 之后"历史记录没了"，就是这里把旧 run 目录删了。
// 保留量按"每次派发 ~1MB"估算，200 条约 200MB，与 MAX_TOTAL_BYTES 同量级。
export const KEEP_RUNS = num(process.env.PI_CODEX_KEEP_RUNS, 200);
export const KEEP_DAYS = num(process.env.PI_CODEX_KEEP_DAYS, 30);
export const MAX_RUN_BYTES = 512 * 1024;
/** events 滚动分段上限：超过就换段，而不是停止记录（研究结论：环形保留尾部 + 明确标注截断） */
export const MAX_EVENT_SEGMENTS = num(process.env.PI_CODEX_EVENT_SEGMENTS, 8);
export const MAX_TOTAL_BYTES = 200 * 1024 * 1024;
/** 无输出多久算"卡住"（秒）。卡住就杀 + 复用会话重试，而不是干等到总超时（那是纯浪费的一次派发） */
// 静默看门狗阈值。240s 太紧：--output-schema 下 codex 生成数百行 JSON 期间一个事件都不发，
// 2026-12-05 真实误杀过一次（静默 247s 被杀，其实在写最终答复）。600s 才是"真的没在动"。
export const IDLE_STALL_SEC = num(process.env.PI_CODEX_IDLE_STALL_SEC, 600);
/** 传输层失败（无最终答复的退出 / 卡住 / 超时）自动重试一次（复用同一 thread，缓存全中） */
export const RETRY_TRANSPORT = process.env.PI_CODEX_RETRY !== "0";
/** 结构化最终答复（codex 用 --output-schema 强约束；qoder 无此选项，解析兜底） */
export const STRUCTURED = process.env.PI_CODEX_STRUCTURED !== "0";
/** 实时看板：Pi TUI 编辑器下方的 agent 活动面板 */
export const WIDGET_ON = process.env.PI_CODEX_WIDGET !== "0";
export const WIDGET_ROWS = 5;
/**
 * 面板第二段显示几行动作（焦点 run 的事件流）。
 *
 * 为什么是 6 而不是 3（2026-12-13 用户裁决）：底部是**唯一不滚动**的观察面，
 * 3 行看不清"它在干嘛"的序列，人还是得往上翻；6 行大约一屏能扫完又不至于把编辑器挤出视野。
 */
export const PANEL_TAIL_LINES = 6;
/** 跨 run 台账（CrewAI memory 的最小实现：同仓库历史结论，后续任务直接命中，省一轮探索） */
export const LEDGER_MAX_LINES = num(process.env.PI_CODEX_LEDGER_LINES, 200);
/** brief 超过这个字符数才落盘让 agent 自己 read（落盘=多一轮；小 brief 直接内联更快） */
export const BRIEF_INLINE_CHARS = num(process.env.PI_CODEX_INLINE_BRIEF_CHARS, 6000);
/** 任务"体量"按字符加权：CJK 每字算 2（中文 120 字 ≈ 英文 240 字符的活量） */
export const MIN_TASK_CHARS = 60;
/** 出现这些词就说明"短描述但活很重"，守卫直接放行（避免误杀“把 npm test 修到全绿”这类） */
export const HEAVY_HINTS = [
	"测试",
	"test",
	"lint",
	"build",
	"构建",
	"修",
	"重构",
	"迁移",
	"排查",
	"调查",
	"实现",
	"生成",
	"补",
	"覆盖",
	"审查",
	"review",
	"refactor",
	"跑通",
	"迁移",
	"升级",
	"接入",
	"拆分",
	"性能",
];
export const MAX_EXCERPT_LINES = 120;
export const MAX_EXCERPT_FILES = 8;
/**
 * 单次派单的自由文本上限。
 *
 * 为什么不靠提示词自律：delegate 的参数会原样进 Pi 的对话历史，每多 1KB 都参与后续每一轮的
 * 重读与注意力分配（实测一轮并行派发曾有 70KB 参数）。业界做法是 schema 上限 + 边界拒绝，
 * 所以这里硬限：目标写短，背景/约束走 files 指针（摘录落在 brief，不进 Pi 历史）。
 */
export const MAX_TASK_CHARS = 2_000;
export const MAX_CONTEXT_CHARS = 1_500;

export const SANDBOX: Record<string, string> = {
	read: "read-only",
	workspace: "workspace-write",
	full: "danger-full-access",
};

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function setMaxDelegations(value: number): void {
	sessionMaxDelegations = value;
	try {
		writeFileSync(budgetFile(), `${JSON.stringify({ maxDelegations: value, updatedAt: new Date().toISOString() }, null, 2)}\n`, "utf8");
	} catch {
		// 落盘失败不影响本会话生效
	}
}

/** 清除持久化上限，回落到环境变量默认值；删除失败时用会话覆盖维持本次 reset 的结果。 */
export function resetMaxDelegations(): number {
	try {
		rmSync(budgetFile(), { force: true });
		sessionMaxDelegations = null;
	} catch {
		sessionMaxDelegations = DEFAULT_MAX_DELEGATIONS;
	}
	return DEFAULT_MAX_DELEGATIONS;
}

export const DEFAULT_BRIEF_LIMITS = { briefBytes: 262144, contextBytes: 65536, filesBytes: 131072, maxFiles: 20 };

/** 宽度按观察面的可用空间分配，截断规则由三个视图共用。 */
export const CARD_ACTION_WIDTH = 160;
export const PANEL_ACTION_WIDTH = 68;
export const FOLLOW_ACTION_WIDTH = 96;
