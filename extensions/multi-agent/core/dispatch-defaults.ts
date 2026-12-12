/**
 * delegate 的「对整批生效」默认值。
 *
 * 为什么单独成文件：`tasks` / `chain` 是各自 map 出 spec 的，之前只 spread 了
 * `preflightOptions()`（steer/handoff/inject/…），于是**顶层 `cwd`、`files`、`creates`、
 * `acceptance`、`context`、`verify` 在批量分支被整批丢弃**。后果不是报错而是静默错位：
 * 预检按 session cwd 解析 files → 批量任务全部"文件不存在"；即使绕过预检，执行也会
 * 落在 session cwd 上（实测 4 个并行任务整批被拒，见 docs/ISSUES.md 2026-12-10）。
 *
 * 边界：这里只做「键的白名单 + 合并顺序」，不解释语义、不校验值——
 * 每个键的含义仍由 `run/brief.ts`（写进 brief）与 `core/brief-lint.ts`（派发前校验）定义。
 * 契约：顶层默认值 < 步骤自身字段；`role` 由调用方决定是否注入，本模块不猜。
 */
import type { TaskSpec } from "./types.js";

type HandoffInput = NonNullable<TaskSpec["handoff"]>;
type InjectionPolicy = NonNullable<TaskSpec["inject"]>;
type AgentName = NonNullable<TaskSpec["agent"]>;

/**
 * 白名单而不是 `...params`：schema 里还有 `task`/`tasks`/`chain`/`resumeRun`/`name` 这类
 * **派发形态**字段，原样铺进每个步骤会让步骤误以为自己是独立派发。
 * `resumeRun` 明确不在列表里：续跑是入口级动作，不是步骤默认值。
 */
export const BATCH_DEFAULT_KEYS = [
	"cwd",
	"sandbox",
	"planOnly",
	"plan",
	"files",
	"roots",
	"creates",
	"verify",
	"acceptance",
	"constraints",
	"context",
	"timeoutSec",
	"inlineBriefing",
	"worktree",
	"structured",
	"maxTools",
	"agent",
	"binPath",
	"profile",
	"model",
	"effort",
	"steer",
	"handoff",
	"inject",
	"allowNonGit",
	"transport",
	"skills",
	"mcp",
	"withMcp",
	"requiredFlags",
] as const;

export type BatchDefaults = {
	cwd?: string;
	sandbox?: string;
	planOnly?: boolean;
	plan?: boolean;
	files?: string[];
	roots?: string[];
	creates?: string[];
	verify?: string;
	acceptance?: string[];
	constraints?: string[];
	context?: string;
	timeoutSec?: number;
	inlineBriefing?: boolean;
	worktree?: boolean;
	structured?: boolean;
	maxTools?: number;
	agent?: AgentName;
	binPath?: string;
	profile?: string;
	model?: string;
	effort?: string;
	steer?: string[];
	handoff?: HandoffInput;
	inject?: InjectionPolicy;
	allowNonGit?: boolean;
	transport?: "exec" | "app-server";
	skills?: string[];
	mcp?: string[];
	withMcp?: string[];
	requiredFlags?: string[];
};

export function sharedDefaults(params: Record<string, unknown>): BatchDefaults {
	const defaults: Record<string, unknown> = {};
	// 只搬运显式给过的键：`undefined` 铺进去会覆盖步骤自己的值与下游的默认判定（如 allowNonGit）。
	for (const key of BATCH_DEFAULT_KEYS) if (params[key] !== undefined) defaults[key] = params[key];
	return defaults as BatchDefaults;
}

/** 顶层默认值 < 步骤字段；role 只在调用方显式给了时注入（工具级 role 对整批生效）。 */
export function mergeDispatchStep(params: Record<string, unknown>, step: Record<string, unknown>, role?: string): Record<string, unknown> {
	return { ...sharedDefaults(params), ...step, ...(role === undefined ? {} : { role }) };
}
