import { createWorktree } from "../bridge/git.js";
import { processStart, signalProcessGroupVerified } from "../core/sys.js";
import { createAttemptBudget } from "../bridge/termination.js";
import type { PermissionsConfig } from "../core/permissions.js";
import { parseAgentReport, validateReportRules, validateReportSchema } from "../core/report.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { checkWriteScope } from "./sandbox-guard.js";
import type { AgentReport, PrepOk, RunResult, TaskSpec } from "../core/types.js";

export interface WorkspaceSnapshot {
	root: string;
	head: string;
	files: Record<string, string>;
	error?: string;
}
export interface ValidationContext {
	spec: TaskSpec;
	permissions?: PermissionsConfig;
	cwd: string;
	baseline: WorkspaceSnapshot;
}
export interface ValidationResult {
	schemaVersion: 1;
	ok: boolean;
	repairable: boolean;
	errors: { code: string; message: string }[];
	/** 不判死但必须留痕的情况（例如非 git 仓库导致改动归因不可用）。 */
	warnings?: { code: string; message: string }[];
	actualFiles: string[];
	permissionExceptions?: string[];
	verify?: { required: boolean; ok: boolean; command?: string; exitCode?: number | null; logRef?: string };
}
const git = (cwd: string, args: string[]) => {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, timeout: 10_000 });
	if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.error?.message ?? result.stderr}`);
	return result.stdout;
};
/**
 * 取 git 顶层目录；不在仓库里就返回 undefined（调用方退回 cwd）。
 * 为什么单独包一层：写作用域判据要用仓库根，而 cwd 可能只是某个子包。
 */
function repoTopLevel(cwd: string): string | undefined {
	try {
		return realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
	} catch {
		return undefined;
	}
}

export function captureWorkspace(cwd: string): WorkspaceSnapshot {
	try {
		const root = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
		const head = git(root, ["rev-parse", "HEAD"]).trim();
		const index = new Map(
			git(root, ["ls-files", "--stage", "-z"])
				.split("\0")
				.filter(Boolean)
				.map((line) => {
					const split = line.indexOf("\t");
					return [line.slice(split + 1), line.slice(0, split)];
				}),
		);
		const records = git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all"]).split("\0");
		const files: Record<string, string> = Object.create(null);
		const add = (path: string, status: string) => {
			const abs = resolve(root, path);
			let content = "deleted";
			try {
				const stat = lstatSync(abs);
				content = `${stat.mode}:${createHash("sha256")
					.update(stat.isSymbolicLink() ? readlinkSync(abs) : readFileSync(abs))
					.digest("hex")}`;
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			}
			files[relative(realpathSync(cwd), abs).split(sep).join("/")] = `${status}:${index.get(path) ?? ""}:${content}`;
		};
		for (let i = 0; i < records.length; i++) {
			if (!records[i]) continue;
			const status = records[i].slice(0, 2);
			add(records[i].slice(3), status);
			if (/[RC]/.test(status)) add(records[++i], status);
		}
		return { root, head, files };
	} catch (error) {
		return { root: cwd, head: "", files: {}, error: String(error) };
	}
}
export function changedSince(before: WorkspaceSnapshot, after: WorkspaceSnapshot): string[] {
	return [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])]
		.filter((path) => before.files[path] !== after.files[path])
		.sort();
}
function normalized(path: string, cwd: string): string | undefined {
	if (!path || isAbsolute(path) || path.includes("\\") || path.includes("\0")) return undefined;
	const rel = relative(cwd, resolve(cwd, path)).split(sep).join("/");
	if (!rel || rel === ".." || rel.startsWith("../")) return undefined;
	try {
		let parent = resolve(cwd, path);
		while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent);
		const physical = relative(realpathSync(cwd), realpathSync(parent));
		if (physical === ".." || physical.startsWith(`..${sep}`) || isAbsolute(physical)) return undefined;
	} catch {
		return undefined;
	}
	return rel;
}
function validateReportFields(parsed: Record<string, any>, error: (code: string, message: string) => void) {
	if (
		["firstError", "evidence", "commands"].some((field) => Object.hasOwn(parsed, field)) ||
		(Array.isArray(parsed.changedFiles) && parsed.changedFiles.some((file: unknown) => typeof file === "object"))
	) {
		const issue = validateReportSchema(parsed);
		if (issue) error("invalid-field", issue);
		else for (const violation of validateReportRules(parsed)) error("report-rule", violation);
		return;
	}
	const fields = ["status", "summary", "report", "changedFiles", "tests", "blocker", "nextStep"];
	for (const key of fields) {
		if (!(key in parsed)) error("missing-field", key);
		else if (
			key === "changedFiles"
				? !Array.isArray(parsed[key]) || !parsed[key].every((p: unknown) => typeof p === "string")
				: typeof parsed[key] !== "string"
		)
			error("invalid-field", key);
	}
	for (const key of Object.keys(parsed)) if (!fields.includes(key)) error("unexpected-field", key);
	if (!["completed", "partial", "blocked"].includes(parsed.status)) error("invalid-field", "status");
}
/**
 * 写作用域与只读边界（**安全**判据，任何契约都必须跑）。
 *
 * 为什么从原来的 `validateChangedFiles` 里拆出来：那个函数被 `customContract` 整段跳过，
 * 于是"自定义答复契约"的任务连 `read-only-changed` / `escape-repo` 都不校验了——
 * 而注释一直写着"只读与越界校验照旧"。I-080 要求评审/侦察这类只读任务不再被**形状**判死，
 * 那条路必须只放宽形状、不能顺手放宽安全。
 */
function validateWriteSafety(
	report: AgentReport | undefined,
	context: ValidationContext,
	validation: ValidationResult,
	error: (code: string, message: string) => void,
	/** 原始声明里的路径（schema 不合法也会被 `parseAgentReport` 丢掉，但**安全**不能依赖形状合法）。 */
	rawDeclared: string[] = [],
) {
	/**
	 * 允许改动的判据是**拒绝表**，不是白名单。
	 *
	 * brief 从 2026-12-09 起就写"仓库内任意文件"（`run/brief.ts` 记录了原因：白名单的
	 * 失败模式是"漏列一个文件就停工"，实测浪费过 5 次派发），但这里的验收曾按
	 * files+creates 判——口径迁移只做了一半。实测（a-share run mxgfs5rh）：agent 按
	 * brief 改了仓库内两个文件，报告 status: completed，验收却报 outside-whitelist
	 * 判 failed。**照着 brief 做反而过不了**。
	 *
	 * 安全边界没有放宽：仓外、.git/、node_modules/、.env* 仍拒绝；只读任务另有
	 * read-only-changed（一个字节都不许改）。
	 */
	const refused = (path: string) => {
		if (path === ".." || path.startsWith("../")) return true;
		if (/(^|\/)(\.git|node_modules)(\/|$)/.test(path)) return true;
		if (/(^|\/)\.env([./]|$)/.test(path)) return true;
		return false;
	};
	const permitted = (path: string) => !refused(path);
	// 声明分两份用途：
	// - `declared`（结构化自报）用于"报得全不全"的比对（mismatch）；
	// - `safetyDeclared` 额外并入原始声明，用于越界/保护路径/只读判定——安全不能因为形状不合法而失明。
	const declared = (report?.changedFiles ?? []).map((file) => file.path);
	const safetyDeclared = [...declared, ...rawDeclared];
	const safeForSafety = safetyDeclared.map((p) => normalized(p, context.cwd));
	for (const [i, path] of safeForSafety.entries()) if (!path || !permitted(path)) error("outside-whitelist", safetyDeclared[i]);
	const safe = declared.map((p) => normalized(p, context.cwd));
	// 归因：diff 里出现、但**报告没自报**的路径，不能一律算成这次 run 干的。
	// 实测踩过：只读调研任务跑着的时候，我在主工作区新建了 docs/specs/*.md，
	// 快照 diff 把它算到调研任务头上 → outside-whitelist + read-only-changed → 任务被判 failed。
	// 而只读沙箱下它根本写不了盘，真相是「并发外部改动」。
	// 规则：**自报的越界 = 真违规（硬失败）**；没自报的 = concurrent-change（警告，留痕不判死）。
	// 代价：真越界但故意不自报的 run 会被降级为警告——所以只读 run 仍靠沙箱执行层兜底（spec R5）。
	// 边界优先于白名单：仓库内一律放行（agent 要有自由度去重构、顺手改调用点），
	// 只有「逃出仓库根」和「受保护路径」才硬拦。
	// 业界同类：codex 的 workspace-write、Claude Code 的仓库内自由 + 危险操作请求批准。
	// allowed 传空 = 仓库内任意放行（与 brief 第 3 节一致）；逃逸与保护路径由
	// checkWriteScope 自己判（它只在 allow 非空时才把"列表外"算 drift）。
	// 根的选取：**git 顶层**，不是 cwd。
	// 反例（2026-12-13 实测）：cwd=repo/packages/fe、改 repo/package.json → 被判 escape-repo 硬失败。
	// "仓库内一律放行"这条设计本来就以仓库为界，cwd 只是任务视角；用 cwd 当根会把子目录任务全判越界。
	const writeRoot = repoTopLevel(context.cwd) ?? context.cwd;
	const changedAbs = [...validation.actualFiles, ...safetyDeclared].map((p) => (isAbsolute(p) ? p : resolve(writeRoot, p)));
	const scope = checkWriteScope(writeRoot, [...new Set(changedAbs)], [], {
		...context.permissions,
		roots: context.spec.roots,
	});
	if (scope.permissionExceptions.length) validation.permissionExceptions = scope.permissionExceptions;
	for (const path of scope.escaped) error("escape-repo", `${path} 在仓库根之外`);
	for (const path of scope.protected) error("protected-path", `${path} 是受保护路径（.git / node_modules / 凭据）`);
	for (const path of scope.drift) {
		validation.errors.push({ code: "scope-drift", message: `${path} 不在 brief 白名单内（仓库内放行，仅审计）` });
	}

	const readOnlyRun = (context.spec.sandbox ?? "workspace") === "read";
	const declaredSet = new Set(safe.filter((p): p is string => Boolean(p)));
	const foreign: string[] = [];
	for (const path of validation.actualFiles) {
		if (declaredSet.has(path)) continue;
		foreign.push(path);
	}
	for (const path of foreign) {
		const outside = !normalized(path, context.cwd) || !permitted(path);
		// 只有**只读 run** 才享受"并发外部改动"豁免：它的沙箱物理上写不了盘，
		// 出现 diff 只能是别人改的。写 run 仍按原行为判失败（否则"改了不报"就能蒙混）。
		if (readOnlyRun) {
			validation.errors.push({
				code: outside ? "concurrent-change-outside-whitelist" : "concurrent-change",
				message: `${path} 改动未被本 run 自报，按并发外部改动处理（未判失败）`,
			});
			continue;
		}
		if (outside) error("outside-whitelist", path);
	}
	for (const path of validation.actualFiles.filter((p) => declaredSet.has(p))) {
		if (!normalized(path, context.cwd) || !permitted(path)) error("outside-whitelist", path);
	}
	if ((context.spec.sandbox ?? "workspace") === "read" && declaredSet.size) error("read-only-changed", [...declaredSet].join(", "));
	// 自报里重复的路径是**声明**问题，属于形状，留在下面的 mismatch 判据里一起看
	return { declaredSet, safe, readOnlyRun };
}

/** 报告的 changedFiles 与盘上实际改动是否对得上（**形状**判据，仅完整契约）。 */
function validateChangedFilesMatch(
	{ declaredSet, safe, readOnlyRun }: { declaredSet: Set<string>; safe: (string | undefined)[]; readOnlyRun: boolean },
	validation: ValidationResult,
	error: (code: string, message: string) => void,
) {
	// 写 run 必须报全（own = 全部实际改动）；只读 run 只和自己的自报比（外来改动已豁免）
	const own = readOnlyRun ? validation.actualFiles.filter((p) => declaredSet.has(p)) : validation.actualFiles;
	if (new Set(safe).size !== safe.length || JSON.stringify([...safe].sort()) !== JSON.stringify([...own].sort()))
		error("changed-files-mismatch", "报告里的 changedFiles 与基线以来的实际改动对不上：漏报或多报了文件。重派时让它按实际改动重填即可");
}
/**
 * 「形状」类判据（B4 去硬报告 schema）。
 *
 * 判据：报告**长什么样**（合法 JSON / 必填字段 / 字段类型 / 规则 / changedFiles 对不上）不再是门槛——
 * 派发类任务的交付物是产物与结论，不是一份符合我方 schema 的 JSON。它们仍然写进 `validation.errors`
 * 作诊断（`/codex log`、回执都能看到），但不再让 `ok=false`。
 *
 * 与另外两组的分界（这两组**照旧硬失败**）：
 * - 安全：`escape-repo` / `protected-path` / `read-only-changed` / `base-drift` / `diff-unavailable`
 * - 验收：`verify-failed` / `verify-changed-workspace` / `missing-final`
 *
 * 反例警示：形状判据曾经把"交完全部结论、但缺 blocker 字段"的评审判成 failed（I-080），
 * 也把散文答复的 qoder 任务逼进格式返工（每条 3~5 credits）。
 */
const SHAPE_CODES = new Set([
	"invalid-json",
	"missing-field",
	"invalid-field",
	"unexpected-field",
	"report-rule",
	// `partial`/`blocked` 自报也不再判失败：blocked 是**合法终态**（agent 在等一个决定），
	// awaiting 通路照旧从 `report.status` 建提问——把"它在等人"判成 failed 正是 I-079 的现场。
	"report-not-completed",
]);

/**
 * 从**原始 JSON**里取声明过的路径（不看 schema 是否合法）。
 *
 * 为什么需要：`parseAgentReport` 会把形状不合法的 `changedFiles` 丢掉，而安全判据不能因此失明——
 * 实测用例 `changedFiles: ["../secret"]`（旧的字符串数组写法）在形状不再判失败之后，
 * 越界声明会连同字段一起消失，`outside-whitelist` 就查不到了。安全只认"声明了什么"，不认"写得合不合规"。
 */
function rawDeclaredPaths(parsed: unknown): string[] {
	const list = (parsed as { changedFiles?: unknown })?.changedFiles;
	if (!Array.isArray(list)) return [];
	return list.flatMap((item) => {
		if (typeof item === "string") return [item];
		if (item && typeof item === "object" && typeof (item as { path?: unknown }).path === "string")
			return [(item as { path: string }).path];
		return [];
	});
}

export function validateReport(
	text: string,
	context: ValidationContext,
	after = captureWorkspace(context.cwd),
): { report?: AgentReport; validation: ValidationResult } {
	const validation: ValidationResult = {
		schemaVersion: 1,
		ok: false,
		repairable: false,
		errors: [],
		actualFiles: changedSince(context.baseline, after),
	};
	const error = (code: string, message: string) => validation.errors.push({ code, message });
	/**
	 * 调用方自定义了答复契约（`spec.respondWith`，讨论的立场 JSON 就是这个）：
	 * 通用 AgentReport 契约（status/summary/report/blocker…）**不再适用**。
	 * 实测 2026-12-13：讨论参与方被套上通用契约 → invalid-field(report/blocker) → 判 failed →
	 * 又去"修报告"并撞上 app-server 的 `thread … is closing`，一个正确答案两次判废。
	 * 只读与越界校验照旧——那些是安全边界，和答复形状无关。
	 */
	const customContract = Boolean(context.spec.respondWith);
	/**
	 * 「只回答，不交结构化报告」的契约（I-080）。
	 *
	 * 两类任务天然没有 status/blocker/nextStep 这套字段：① 调用方给了自己的答复契约（`respondWith`，
	 * 讨论立场就是）；② **只读 + 指定了角色**的评审/侦察（`role: reviewer|recon|qa-browser…`）——
	 * 它们的交付物是结论本身。对它们跑通用形状校验 = 用错标尺，实测连续两轮评审都因此判 failed，
	 * 报告正文却完整（I-080）。
	 * 放宽的**只有形状**：写作用域、只读边界、验收命令照旧（见 validateWriteSafety 的注释）。
	 */
	const answerOnly = customContract || ((context.spec.sandbox ?? "workspace") === "read" && Boolean(context.spec.role?.trim()));
	let report: AgentReport | undefined;
	/** 解析出来的**原始 JSON**（安全判据用它取"声明了什么"，不受形状合法性影响）。 */
	let rawReport: unknown;
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	const candidate = start >= 0 && end > start ? text.slice(start, end + 1) : text;
	try {
		const parsed = JSON.parse(candidate);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("expected an object");
		rawReport = parsed;
		report = parseAgentReport(candidate);
		const fields = { ...(parsed as Record<string, unknown>) };
		if (!Object.hasOwn(fields, "tests")) fields.tests = "";
		if (!answerOnly) validateReportFields(fields, error);
	} catch (e) {
		if (!(e instanceof SyntaxError)) {
			error("invalid-json", "最终答复须为一个合法 JSON 对象");
		} else {
			// 散文容忍**只对有散文倾向、且没有 provider 级 schema 强制的一方**开（qoder 系）。
			// codex 有 `--output-schema`：它回散文就说明契约真的破了，必须保留 invalid-json 这个信号，
			// 否则"形状由接口强制"这条设计前提会被悄悄抹掉，出问题也查不出来。
			// 只读 + 角色的任务连 agent 都不必限定：评审/侦察本来就可以回散文（I-080）。
			const tolerateProse = answerOnly || (context.spec.agent ?? "codex") !== "codex";
			const salvaged = tolerateProse ? parseAgentReport(candidate) : undefined;
			if (!salvaged) {
				error("invalid-json", "最终答复须为一个合法 JSON 对象");
			} else {
				report = salvaged;
				const fields = { ...(salvaged as Record<string, unknown>) };
				// 只补 `tests`：blocker/nextStep 缺省会影响 DAG 的父失败传播判定
				// （实测补全部默认值让 4 条 dag/validation 用例红）。**不要顺手补别的**。
				if (!answerOnly) {
					if (!Object.hasOwn(fields, "tests")) fields.tests = "";
					validateReportFields(fields, error);
				}
			}
		}
	}
	// 只读任务不校验 base-drift：它不可能污染基线，仅仅因为别的进程在此期间提交就判failed 是假警报
	// （实测踩过：一个只读列目录的任务因为并行提交被标 failed）。
	const readOnly = (context.spec.sandbox ?? "workspace") === "read";
	// fail-closed 是契约：**不可验证 = 不可信**。git 不可用时不能假装"没有改动"，
	// 否则一次跑在非 git 目录里的任务会被当成"零改动完成"（实测踩过）。
	// 测试要跑在 git 仓库里；不能跑的场景请用 sandbox:"read"（只读任务另走 read-only-changed）。
	if (context.baseline.error || after.error) error("diff-unavailable", context.baseline.error ?? after.error!);
	else if (!readOnly && (context.baseline.head !== after.head || context.baseline.root !== after.root))
		// 提示要能指导动作：实测 3 小时内 2 次 base-drift 都是用户自己在这期间提交了别的任务，
		// 原来的 "Git HEAD/root changed during execution" 只说了现象，用户不知道该怎么办。
		error(
			"base-drift",
			"执行期间 git HEAD 或仓库根变了（多半是别的任务/你自己刚提交）。本次结论作废，但产物通常仍有效：检查改动后重新派发即可，不需要改代码",
		);
	// 安全边界对**所有**契约都跑（只读/越界/保护路径/基线漂移）；形状判据只做诊断。
	const writeScope = validateWriteSafety(report, context, validation, error, rawDeclaredPaths(rawReport));
	// `changed-files-mismatch` 是唯一一条**按来源分流**的形状判据（评审 R2）：结构化报告里它是
	// "改了不报"的唯一拦截点（actualFiles 只证明盘上有什么，证明不了它诚实自报）；散文兜底的
	// changedFiles 恒为空，拿它比对是错标尺（会把每个散文任务都判成"漏报"）。
	if (!answerOnly && report?.provenance !== "prose") validateChangedFilesMatch(writeScope, validation, error);
	if (!answerOnly && (report?.status === "partial" || report?.status === "blocked")) error("report-not-completed", report.status);
	/**
	 * 产物存在性（B4 §4 的止损条件）：**completed ≠ 干完了**。
	 *
	 * 去硬 schema 之后没有形状门槛，最后一道诚实性判据必须落在"盘上到底有没有东西"：
	 * 写任务报 completed 却既无实际改动也无补丁，说明要么没干、要么只做了只读分析——
	 * 后者应该用 `sandbox:"read"` 或 `planOnly:true` 派发（这两个是机器已知的"按设计不产出文件"）。
	 * 只读 spec + git diff，不做文本猜测，也不要求 agent 额外声明字段。
	 */
	const planOnlyRun = Boolean(context.spec.planOnly);
	// 只对**声明要改代码的**任务判（`worktree: true` = 走合并流程的写任务）：那种任务零改动一定是错的
	// （合并门也会判"worktree 里没改动"）。其余任务（默认 sandbox 下写文档/给结论）交付物本来就是文本，
	// 一刀切"零改动即失败"会把绝大多数正常派发判死——实测一次红了 14 条用例，全是文本交付任务。
	// 只读任务也豁免（交付物就是文本）：`answerOnly` 还要求带 role，而这里没有 role 的只读任务同样不该被拦。
	const requiresArtifacts = context.spec.worktree === true && !readOnly;
	if (
		requiresArtifacts &&
		!answerOnly &&
		!planOnlyRun &&
		report?.status !== "blocked" &&
		report?.status !== "partial" &&
		validation.actualFiles.length === 0
	)
		error(
			"no-artifacts",
			'这次 run 报 completed，但工作区零改动、也没有补丁。若本来就只做验证/只读分析，请用 sandbox:"read" 或 planOnly:true 重派；否则说明活没干——检查 brief 与产出后重派',
		);
	// concurrent-change* 是「留痕不判死」的观察项（见 validateChangedFiles 的归因说明），
	// 不能把它们算成失败，否则豁免等于没做。
	validation.ok = validation.errors.every(
		(e) => e.code.startsWith("concurrent-change") || e.code === "scope-drift" || SHAPE_CODES.has(e.code),
	);
	// 可修复性只看"能被重报修好"的错误：观察项（concurrent-change*/scope-drift）既不判失败，
	// 也不该剥夺修复资格——否则"格式错 + 并发改动留痕"这种最常见组合会被判成不可修复。
	// 形状类也不进 blocking：它们不再判失败，自然也不该触发"重报一次就能修好"的返工。
	const blocking = validation.errors.filter(
		(e) => !e.code.startsWith("concurrent-change") && e.code !== "scope-drift" && !SHAPE_CODES.has(e.code),
	);
	validation.repairable =
		!validation.ok &&
		blocking.every((e) =>
			["invalid-json", "missing-field", "invalid-field", "unexpected-field", "report-rule", "changed-files-mismatch"].includes(
				e.code,
			),
		);
	return { report, validation };
}
/** Legacy mode preserves its old fallback; strict mode validates only after reading -o. */
export function readFinalMessage(result: RunResult, path: string, context?: ValidationContext): void {
	let missing = false;
	try {
		const text = readFileSync(path, "utf8").trim();
		if (text || context) result.lastMessage = text;
	} catch {
		missing = result.agent === "codex";
	}
	if (context) {
		const checked = validateReport(result.lastMessage, context);
		result.structured = checked.report;
		result.validation = checked.validation;
		if (missing) {
			result.validation.ok = false;
			result.validation.repairable = false;
			result.validation.errors.push({ code: "missing-final", message: "Authoritative last.md is missing" });
		}
	}
}
/**
 * 一次 attempt 之后必须核对"这一轮到底动了什么"。
 *
 * 修复（format repair）本该只改格式，如果它动了工作区，说明 agent 顺手改到了别处；
 * 这类改动不能算通过，否则 verify 会在一个已经变形的基线上跑，结论不可信。
 * base drift 同理：HEAD 变了就意味着这一轮的验证对象已经不是当初那份代码。
 */
export function checkRepairWorkspace(
	result: RunResult,
	cwd: string,
	baseline: WorkspaceSnapshot,
	options: { readOnly?: boolean } = {},
): void {
	// 只读 run 的修复轮**物理上写不了盘**：此时工作区变化只可能是并发外部改动
	// （实测：任务跑着的时候我自己在同一个仓库提交了代码 → 任务明明成功了却被判 failed）。
	// 与 `validateReport` 里 read-only 的 "concurrent-change" 豁免同一条口径。
	if (options.readOnly) return;
	const after = captureWorkspace(cwd);
	if (!after.error && !baseline.error && after.head === baseline.head && !changedSince(baseline, after).length) return;
	result.validation?.errors.push({ code: "repair-changed-workspace", message: "Format repair changed the workspace" });
	if (result.validation) {
		result.validation.ok = false;
		result.validation.repairable = false;
	}
	result.status = "failed";
	result.error = "Format repair changed the workspace";
}

export function resetFinalMessage(runDir: string): void {
	rmSync(join(runDir, "last.md"), { force: true });
}
export function writeValidation(result: RunResult, attempt: number, kind: string): boolean {
	try {
		const path = join(result.runDir, "validation.json");
		let history: { attempt: number; kind: string }[] = [];
		if (existsSync(path)) history = JSON.parse(readFileSync(path, "utf8")).history;
		const reportRef = join(result.runDir, `report-attempt-${attempt}.md`);
		result.reportRef = reportRef;
		result.validationRef = path;
		// 这里刻意保留**原文**（I-089 的边界）：report-attempt-N.md 是"这一轮到底交了什么"的冻结证据，
		// 清洗只发生在给人看的 report.md。把原文洗干净 = 审计无从对账。
		writeFileSync(reportRef, result.lastMessage);
		const receipt = {
			attemptId: result.attemptId ?? randomUUID(),
			attempt,
			kind,
			status: result.status,
			reportRef,
			validation: result.validation,
		};
		// The host records execution first, then updates the same attempt after final verify.
		const previous = history.findLastIndex((entry) => entry.attempt === attempt);
		if (previous >= 0) history[previous] = { ...receipt, kind: history[previous].kind };
		else history.push(receipt);
		const data = { schemaVersion: 1, runId: result.id, history, final: { ...receipt, kind: history.at(-1)!.kind } };
		writeFileSync(`${path}.tmp`, JSON.stringify(data, null, 2));
		renameSync(`${path}.tmp`, path);
		return true;
	} catch {
		result.bridgeError = "validation persistence failed";
		return false;
	}
}
export async function verifyResult(result: RunResult, context: ValidationContext, signal?: AbortSignal): Promise<void> {
	if (!result.validation?.ok || result.status !== "completed") return;
	const beforeVerify = captureWorkspace(context.cwd);
	const command = context.spec.verify?.trim();
	result.validation.verify = { required: !!command, ok: !command };
	if (!command) return;
	const logRef = join(result.runDir, "validation-verify.log");
	const outcome = await new Promise<{ exitCode: number | null; output: string }>((done) => {
		let output = "",
			settled = false;
		const proc = spawn("bash", ["-lc", command], { cwd: context.cwd, stdio: ["ignore", "pipe", "pipe"], detached: true });
		const kill = () => {
			try {
				// 先验证组长身份：直接 kill(-pid) 在 pgid 被复用时会打到别的进程组
				const leader = proc.pid ? processStart(proc.pid) : undefined;
				if (leader) signalProcessGroupVerified(proc.pid!, "SIGKILL", leader);
				else proc.kill("SIGKILL");
			} catch {}
		};
		const timer = setTimeout(kill, Math.min(context.spec.timeoutSec ?? 60, 300) * 1000);
		const finish = (exitCode: number | null) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", kill);
			done({ exitCode, output });
		};
		proc.stdout.on("data", (d) => {
			output = (output + d.toString()).slice(-512_000);
		});
		proc.stderr.on("data", (d) => {
			output = (output + d.toString()).slice(-512_000);
		});
		proc.on("error", (e) => {
			output += String(e);
			finish(null);
		});
		proc.on("close", finish);
		if (signal?.aborted) kill();
		else signal?.addEventListener("abort", kill, { once: true });
	});
	let ok = outcome.exitCode === 0 && !signal?.aborted;
	try {
		writeFileSync(logRef, `$ ${command}\n${outcome.output}\nexit=${outcome.exitCode}\n`);
	} catch {
		ok = false;
	}
	result.validation.verify = { required: true, ok, command, exitCode: outcome.exitCode, logRef };
	if (!ok) {
		result.validation.ok = false;
		result.validation.repairable = false;
		result.validation.errors.push({ code: "verify-failed", message: `verify exit ${outcome.exitCode}` });
	}
	const after = captureWorkspace(context.cwd);
	if (
		after.error ||
		after.head !== beforeVerify.head ||
		changedSince(beforeVerify, after).length > 0 ||
		((context.spec.sandbox ?? "workspace") === "read" && changedSince(context.baseline, after).length)
	) {
		result.validation.ok = false;
		result.validation.repairable = false;
		result.validation.errors.push({ code: "verify-changed-workspace", message: "Workspace changed during verification" });
	}
}
/**
 * 「这次派发可以算通过吗」的唯一判据。
 *
 * 契约变更（B4 去硬 schema）：不再要求 agent 自报 `status === "completed"`。
 * 那条要求本质是形状门槛，它把"没写 status 的散文答复"判成失败（实测 qoder 最常见）。
 * 保留的只有**语义**：它自报 blocked/partial 就说明没做完，不算通过（blocked 正常会走 awaiting）。
 */
export function accepted(result: RunResult): boolean {
	const declared = result.structured?.status;
	return (
		result.status === "completed" &&
		declared !== "blocked" &&
		declared !== "partial" &&
		result.validation?.ok === true &&
		result.validation.verify?.ok === true &&
		!result.bridgeError
	);
}

export function prepareWorkspace(spec: TaskSpec, p: PrepOk, options: { permissions?: PermissionsConfig; answerWorktree?: string }) {
	let wt: string | undefined = options.answerWorktree;
	let runCwd = wt ?? p.cwd;
	if (spec.worktree) {
		const w = createWorktree(p.cwd, p.runId);
		if (w.error) return { error: w.error };
		wt = w.path;
		runCwd = w.path as string;
	}
	// 验收恒开：baseline 必须在 agent 实际使用的 checkout 里捕获，
	// diff-unavailable 的 fail-closed 契约不再有开关可以绕开。
	const validationContext = { spec, permissions: options.permissions, cwd: runCwd, baseline: captureWorkspace(runCwd) };
	return { wt, runCwd, validationContext, budget: createAttemptBudget() };
}
