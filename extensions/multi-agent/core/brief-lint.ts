/**
 * 把工作目录、摘录预算和输出 schema 的错误留在 spawn 之前，避免消耗派发配额。
 * 摘录预算与 brief 生成器共用限制，输出 schema 预检与 Codex 的严格契约对齐。
 * brief 诊断由委派入口汇总，schema 写盘失败由编排直接拒绝。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { checkAgentsConfig, resolveBriefLimits, type BriefLimits } from "./agents-config.js";
import { looksLikeBrowserTask } from "./browser-task.js";
import { AGENTS_FILE, DEFAULT_BRIEF_LIMITS, MAX_CONTEXT_CHARS, MAX_EXCERPT_FILES, MAX_EXCERPT_LINES, MAX_TASK_CHARS } from "./config.js";
import { isGitRepo } from "./shell.js";
import { collectFacts } from "./facts.js";
import type { TaskSpec } from "./types.js";

export interface DelegationPreflightOptions {
	allowNonGit?: boolean;
	transport?: "app-server" | "sdk-qoder";
	skills?: string[];
	mcp?: string[];
	requiredFlags?: string[];
	/** 显式启用的 MCP server 名单（进 TaskSpec.withMcp；未知名字在派发边界报错） */
	withMcp?: string[];
}

interface BriefDiagnostic {
	field: string;
	message: string;
}

function existingParent(path: string): string {
	try {
		lstatSync(path);
		return path;
	} catch (error) {
		const parent = dirname(path);
		if ((error as NodeJS.ErrnoException).code !== "ENOENT" || parent === path) throw error;
		return existingParent(parent);
	}
}

/** `path:12-20` → `path`：file 条目的行区间只影响摘录，不影响路径比较。 */
const stripRange = (entry: string): string => entry.replace(/^([^:]+):\d+(-\d+)?$/, "$1");

/**
 * 超长 task 落盘到一个稳定路径（内容哈希命名，重复派发同一个 brief 命中同一文件）。
 *
 * 为什么必须给出去路：硬限本身是对的（task 会进 Pi 每轮的历史），但只说「改短」时，
 * 写多步 chain 完整规格的人只能手写一遍外置文件再重派（实测：一次硬拒 + 一轮全量重写）。
 * 落盘+回填路径让同一条错误信息自带可执行方案。
 */
function landOversizedTask(task: string): string {
	const dir = join(tmpdir(), "pi-agent-task");
	const path = join(dir, `task-${createHash("sha256").update(task).digest("hex").slice(0, 12)}.md`);
	mkdirSync(dir, { recursive: true });
	writeFileSync(path, task.endsWith("\n") ? task : `${task}\n`);
	return path;
}

/** 文件是否已被 git 跟踪（区分"真的已存在"与"上次残留"）。git 不可用时按"已跟踪"处理，宁可保守。 */
function isTrackedByGit(path: string): boolean {
	try {
		const dir = dirname(path);
		// 不在 git 仓库里时**保守判"已存在"**：没有版本控制就没有"残留 vs 既有"的区分依据，
		// 这时候放过覆盖比拦住更危险。
		const inside = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: dir, encoding: "utf8", timeout: 4000 });
		if (inside.status !== 0) return true;
		const out = spawnSync("git", ["ls-files", "--error-unmatch", "--", relative(dir, path) || path], {
			cwd: dir,
			encoding: "utf8",
			timeout: 4000,
		});
		return out.status === 0;
	} catch {
		return true;
	}
}

/** 向上找最近的 `.git`，返回该仓库根（没有则 undefined）。用于判断"证据是否在另一个仓库"。 */
function gitRootOf(start: string): string | undefined {
	let current = start;
	for (let depth = 0; depth < 40; depth++) {
		if (existsSync(join(current, ".git"))) return current;
		const parent = dirname(current);
		if (parent === current) return undefined;
		current = parent;
	}
	return undefined;
}

export function lintDelegationBrief(
	spec: TaskSpec & DelegationPreflightOptions,
	baseCwd: string,
	limits: BriefLimits = DEFAULT_BRIEF_LIMITS,
): { ok: boolean; errors: BriefDiagnostic[]; warnings: BriefDiagnostic[] } {
	const errors: BriefDiagnostic[] = [];
	const warnings: BriefDiagnostic[] = [];
	// An answer can resume in its original worktree, where relative excerpts may resolve differently.
	const cwd = resolve(baseCwd, spec.answer?.worktree ?? spec.cwd ?? ".");
	try {
		if (!statSync(cwd).isDirectory()) throw new Error("不是目录");
		accessSync(cwd, constants.R_OK | constants.X_OK);
	} catch {
		return { ok: false, errors: [{ field: "cwd", message: `${cwd} 不是可访问目录，请指定有效的工作目录` }], warnings };
	}
	// allowNonGit:true 是「我知道这不是仓库，继续」的显式确认，不该再提示一遍；
	// 它的存在意义就是把这条从默认警告里摘掉（否则参数等于没用）。
	if (!isGitRepo(cwd) && spec.allowNonGit !== true) {
		(spec.allowNonGit === false ? errors : warnings).push({
			field: "cwd",
			message: `${cwd} 不在 Git 仓库中，请改用仓库目录或设置 allowNonGit:true`,
		});
	}

	let filesBytes = 0;
	// 参数长度硬限：delegate 的参数会原样进 Pi 的对话历史（实测一次并行派发 70KB），
	// 每多 1KB 都参与后续每一轮的重读与注意力分配。只靠 prompt 提醒写短管不住，
	// 所以在这里拒绝，并把「怎么改」写进错误里（业界做法：schema 上限 + 边界拒绝）。
	if ((spec.task?.length ?? 0) > MAX_TASK_CHARS)
		errors.push({
			field: "task",
			message: `超过 ${MAX_TASK_CHARS} 字符（当前 ${spec.task?.length}）。已把全文落到 ${landOversizedTask(spec.task ?? "")}：task 只留一句话目标，改用 files:["<该路径>"] 引用完整规格（files 接受仓库外绝对路径），验收写 acceptance。`,
		});
	if ((spec.context?.length ?? 0) > MAX_CONTEXT_CHARS)
		errors.push({
			field: "context",
			message: `超过 ${MAX_CONTEXT_CHARS} 字符（当前 ${spec.context?.length}）。只写结论 + path:line，不要贴文件原文或命令输出。`,
		});
	const files = new Set<string>();
	for (const [index, entry] of (spec.files ?? []).entries()) {
		const range = entry.match(/^([^:]+):(\d+)(?:-(\d+))?$/);
		const path = resolve(cwd, range?.[1] ?? entry);
		try {
			const stat = statSync(path);
			if (!stat.isFile()) throw new Error("不是文件");
			accessSync(path, constants.R_OK);
			files.add(realpathSync(path));
			// 预算针对模型收到的摘录。按整文件计费会误拒只引用几行的大文件。
			if (index < Math.min(MAX_EXCERPT_FILES, limits.maxFiles) && stat.size <= 256 * 1024) {
				const start = Math.max(Number(range?.[2] ?? 1), 1);
				const end = range?.[3] ? Number(range[3]) : start + MAX_EXCERPT_LINES - 1;
				filesBytes += Buffer.byteLength(
					readFileSync(path, "utf8")
						.split("\n")
						.slice(start - 1, end)
						.join("\n"),
				);
			}
		} catch {
			// 回显解析基准：路径校验曾经用 session cwd 而任务在 `cwd` 里跑，报错只说「不存在」
			// 时用户只能反推基准（实测一轮派发整批报废）。
			const raw = range?.[1] ?? entry;
			const fromSession = resolve(baseCwd, raw);
			const hint =
				fromSession !== path && existsSync(fromSession)
					? `；该路径在 session cwd 下存在（${fromSession}），检查 cwd 与 files 是否用了不同基准`
					: "";
			errors.push({
				field: `files[${index}]`,
				message: `${entry} 不存在或不可读（按 cwd 解析为 ${path}${hint}），请修正路径或移除此项`,
			});
		}
	}

	// —— 证据可达性（ISSUES「连续 7 次 blocked」的 B 方案）——
	// 只做"零额外派发"的静态判断：拿不到的证据不该等到 agent 开工后才发现。
	// 1) CLI 路径写错：派发必然失败，但只有到那时才知道（白等一轮）。
	if (spec.binPath && !existsSync(spec.binPath))
		errors.push({
			field: "binPath",
			message: `${spec.binPath} 不存在：先 bash 探测（which/绝对路径）再传，否则这一轮必然起不来`,
		});
	// 2) 只读沙箱 + 要求新建文件：自相矛盾，agent 一定会停工。
	if (spec.sandbox === "read" && (spec.creates?.length ?? 0) > 0)
		errors.push({
			field: "creates",
			message: "sandbox=read 却给了 creates：只读沙箱改不了文件，请换成 workspace 或去掉 creates",
		});
	// 2.5) 只读沙箱 + 浏览器任务：点不了按钮，验收必然退化成"看渲染"（实测三次）。
	if (spec.sandbox === "read" && looksLikeBrowserTask(spec.task, spec.acceptance))
		warnings.push({
			field: "sandbox",
			message:
				"这是浏览器/页面型任务，但 sandbox=read：点不了按钮/表单，验收只能退化为“看渲染”。要真交互请用 sandbox: workspace，并在 constraints 里写明「允许点击，但不得提交/删除」。",
		});
	// 3) 证据在**另一个 git 仓库**：agent 的 cwd 在本仓，跨仓读取要额外的路径权限
	//    （qoder 系对 cwd 外一律审批，非交互即失败）。这类证据要么贴摘录，要么先说清。
	const foreignRepos = (spec.files ?? [])
		.map((entry) => resolve(cwd, entry.replace(/^([^:]+):(\d+)(?:-(\d+))?$/, "$1")))
		.filter((path) => {
			const nested = gitRootOf(dirname(path));
			return nested !== undefined && nested !== cwd && !nested.startsWith(cwd + sep);
		});
	if (foreignRepos.length)
		warnings.push({
			field: "files",
			message: `这些证据在另一个 git 仓库里（${foreignRepos.slice(0, 3).join("、")}）：agent 的工作目录是本仓，跨仓读取要额外权限（qoder 系会被审批拦住）。建议把关键片段贴进 context，或明确允许它只读那个路径。`,
		});

	// 我（主 agent）最容易犯的错：**brief 里点名了一个路径，却没写进 files/creates**。
	// 外部 agent 现在按"仓库内自由"执行不会因此停工，但这个路径通常就是本次任务的关键文件——
	// 它没被摘录进 brief，agent 就得自己摸索，等于把成本推给模型。这里只**警告**（不拦），
	// 因为 brief 提到路径并不总意味着要改它。
	const mentioned = [...String(spec.task ?? "").matchAll(/(?:^|[\s`（(])((?:[\w.-]+\/)+[\w.-]+\.[a-z]{1,5})/g)].map((m) => m[1]);
	// 比对前先归一化到「相对任务 cwd」：task 正文里常写不带前缀的 `docs/spec/x.md`，
	// 而 files 里是 `agent-desktop/pkg/docs/spec/x.md`。按字面比会稳定误报，而假警告一多，
	// 真警告（漏列关键文件 → 不会被摘录）就没人看了。
	const declaredRelatives = [...(spec.files ?? []), ...(spec.creates ?? [])].map((entry) =>
		relative(cwd, resolve(cwd, stripRange(entry))),
	);
	const missing = [...new Set(mentioned)].filter((path) => {
		const target = relative(cwd, resolve(cwd, path));
		return !declaredRelatives.some(
			(declared) => declared === target || declared.endsWith(`/${target}`) || target.endsWith(`/${declared}`),
		);
	});
	if (missing.length)
		warnings.push({
			field: "task",
			message: `任务里提到的路径没有进 files/creates：${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}（不拦，但相关文件不会被摘录进 brief）`,
		});

	// facts 必须可解析：路径错/行区间错等于"带了一份假事实"进 brief，宁可派发前拒绝。
	for (const error of collectFacts(cwd, spec.facts).errors) errors.push({ field: "facts", message: error });

	// 恢复（问答答复、重报）时 creates 里的文件是**上一次 attempt 自己建的**：
	// 再按"已存在就拒绝"判等于把正常续跑拦死（实测：答复无法派发，错误信息还指向
	// 一个 agent 刚创建的文件，用户完全看不懂）。只在首次派发时做这个检查。
	const creatingFirstTime = spec.answer === undefined;
	const createsToCheck: [number, string][] = creatingFirstTime ? [...(spec.creates ?? []).entries()] : [];
	for (const [index, entry] of createsToCheck) {
		const field = `creates[${index}]`;
		const path = resolve(cwd, entry);
		try {
			if (existingParent(path) === path) {
				// 「已存在」有两种完全不同的成因，混在一起报错会把人/模型都引向错误结论：
				// ① 版本库里的文件（真的已存在）→ 硬拒：往既有文件上叠加内容通常是搞错了对象；
				// ② **未跟踪**的残留（上次 run 的产物、被 kill 的半成品）→ 只警告并如实说明，
				//    因为最常见的场景就是"重派同一个任务"，硬拒会把它变成死循环（实测：连拒 3 次）。
				if (isTrackedByGit(path)) errors.push({ field, message: `${entry} 已在版本库里（真的已存在），改用 files 或换路径` });
				else
					warnings.push({
						field,
						message: `${entry} 已存在但**未纳入版本控制**（多半是上次 run 的残留/半成品）：会被本次覆盖。要保留就先用 files 引用或换个路径。`,
					});
				continue;
			}
			const parent = existingParent(dirname(path));
			// Resolve the existing ancestor so a symlink cannot hide overlap with files.
			const destination = join(realpathSync(parent), path.slice(parent.length));
			if (
				[...files].some((file) => destination === file || destination.startsWith(file + sep) || file.startsWith(destination + sep))
			) {
				errors.push({ field, message: `${entry} 与 files 重叠，请更换 creates 路径` });
				continue;
			}
			if (!statSync(parent).isDirectory()) throw new Error("父路径不是目录");
			accessSync(parent, constants.W_OK | constants.X_OK);
		} catch {
			errors.push({ field, message: `${entry} 的父目录不可写，请选择可写目录` });
		}
	}

	// qoder（Claude Code 系）读不到 cwd 之外的文件：提前说清，别等它跑完才在 report 尾部发现。
	const outside = (spec.files ?? []).filter(
		(entry) => isAbsolute(stripRange(entry)) && !resolve(stripRange(entry)).startsWith(cwd + sep),
	);
	if (outside.length && spec.agent === "qoder")
		warnings.push({
			field: "files",
			message: `这些路径在工作目录之外（${outside.slice(0, 3).join("、")}）：qoder 对 cwd 外文件需要审批、非交互会被拒。已按摘录内联进 brief，但 brief 正文也传不过去时应改用仓库内路径（例如 .pi-tmp/）。`,
		});
	if (spec.verify?.trim()) {
		// 临时目录会被系统清理（实测一次会话内 3 次）：venv 一没，agent 要么回落系统解释器、
		// 要么直接 exit 127，于是"验证"结论全是假的。这里只警告——有人确实只能这么写。
		if (/\/(?:tmp|var\/tmp)\//.test(spec.verify))
			warnings.push({
				field: "verify",
				message:
					"verify 依赖临时路径（/tmp 或 /var/tmp）：这些目录会被系统清理（实测一次会话内被清 3 次），清理后 agent 的验证结论会失真（常常是用例数悄悄变少而不报错）。建议改成仓库内或 ~/.cache 下的持久路径。",
			});
		// Syntax and command lookup catch common setup errors without executing the verification body.
		const shellOptions = { cwd, timeout: 1000, env: { ...process.env, BASH_ENV: "" } };
		const parse = spawnSync("bash", ["--noprofile", "--norc", "-n"], { ...shellOptions, input: spec.verify });
		const command = spec.verify.trim().match(/^([\w./-]+)(?=\s|$)/)?.[1];
		if (parse.status !== 0) {
			errors.push({ field: "verify", message: `命令无法解析，请检查引号和 Shell 语法（${spec.verify}）` });
		} else if (
			command &&
			spawnSync("bash", ["--noprofile", "--norc", "-c", 'command -v -- "$1"', "verify", command], shellOptions).status !== 0
		) {
			errors.push({ field: "verify", message: `找不到命令 ${command}，请修正命令或配置 PATH` });
		}
	}
	// Byte limits account for multibyte excerpts and keep combined context within the brief budget.
	const contextBytes = Buffer.byteLength(spec.context ?? "");
	const byteBudgets = [
		{ field: "context", actual: contextBytes, limit: limits.contextBytes, advice: "把大段内容保存到文件并用 files 引用必要的行" },
		{ field: "files", actual: filesBytes, limit: limits.filesBytes, advice: "用路径:起始行-结束行缩小摘录，或移除无关文件" },
		{ field: "context/files", actual: contextBytes + filesBytes, limit: limits.briefBytes, advice: "缩短 context 并减少 files 摘录" },
	];
	for (const { field, actual, limit, advice } of byteBudgets) {
		if (actual > limit) errors.push({ field, message: `实际 ${actual} 字节，上限 ${limit} 字节，请${advice}` });
	}
	if ((spec.files?.length ?? 0) > limits.maxFiles) {
		errors.push({ field: "files", message: `实际 ${spec.files?.length} 个文件，上限 ${limits.maxFiles} 个，请移除无关文件` });
	}
	return { ok: !errors.length, errors, warnings };
}

export function lintDelegateTasks(specs: readonly (TaskSpec & DelegationPreflightOptions)[], baseCwd: string, chainCwd?: string) {
	const { config, errors, warnings } = checkAgentsConfig();
	// 只回显单行"某键不合法"时，调用方看到的是一次莫名其妙的派发失败（实测：用户以为
	// resumeRun 坏了，其实是他自己 agents.json 里多了一个键）。这里把出处和处置写全。
	if (errors.length)
		return {
			errors: [`agents.json 校验失败：${errors.join("；")}。修好 ${AGENTS_FILE} 才能派发（/agent profile list 可看当前值）`],
			warnings,
		};
	const limits = resolveBriefLimits(config);
	for (const spec of specs) {
		const result = lintDelegationBrief({ ...spec, cwd: spec.cwd ?? chainCwd }, baseCwd, limits);
		const format = ({ field, message }: BriefDiagnostic) => `${spec.name ?? "delegate"} ${field}: ${message}`;
		errors.push(...result.errors.map(format));
		warnings.push(...result.warnings.map(format));
	}
	return { errors, warnings };
}

// Codex 严格模式会逐层检查对象。旧版预检只接受扁平字段，会误拒包含索引对象的合法 schema。
function validateOutputNode(value: unknown, field: string, root = false): void {
	const reject = (reason: string): never => {
		throw new Error(`${field}: ${reason}`);
	};
	if (!value || typeof value !== "object" || Array.isArray(value)) return reject("需要 schema 对象");
	const node = value as Record<string, unknown>;
	const types = Array.isArray(node.type) ? node.type : [node.type];
	const primary = types.find((type) => type !== "null") ?? "null";
	const allowed = ["type", "description"];
	if ("anyOf" in node) {
		if (root || !Array.isArray(node.anyOf) || node.anyOf.length < 2) return reject("anyOf 需要至少两个分支");
		allowed.splice(0, 1, "anyOf");
		node.anyOf.forEach((branch, index) => validateOutputNode(branch, `${field}.anyOf[${index}]`));
	} else {
		if (
			(root && node.type !== "object") ||
			types.length < 1 ||
			types.length > 2 ||
			(types.length === 2 && (!types.includes("null") || primary === "null")) ||
			typeof primary !== "string" ||
			!["object", "array", "string", "integer", "null"].includes(primary)
		)
			return reject("type 不在输出 schema 支持范围内");
		if (primary === "object") {
			allowed.push("additionalProperties", "required", "properties");
			const { properties, required } = node;
			if (node.additionalProperties !== false || !properties || typeof properties !== "object" || Array.isArray(properties))
				return reject("对象需要 properties 和 additionalProperties: false");
			const keys = Object.keys(properties);
			if (
				!Array.isArray(required) ||
				!keys.length ||
				required.length !== keys.length ||
				new Set(required).size !== keys.length ||
				keys.some((key) => !required.includes(key))
			)
				return reject("required 必须恰好列出所有 properties 字段");
			for (const [key, child] of Object.entries(properties)) validateOutputNode(child, `${field}.properties.${key}`);
		}
		if (primary === "array") {
			allowed.push("items", "minItems", "maxItems");
			validateOutputNode(node.items, `${field}.items`);
			for (const bound of [node.minItems, node.maxItems]) {
				if (bound !== undefined && (typeof bound !== "number" || !Number.isSafeInteger(bound) || bound < 0))
					return reject("数组长度限制需要非负整数");
			}
			if (typeof node.minItems === "number" && typeof node.maxItems === "number" && node.minItems > node.maxItems)
				return reject("minItems 不能大于 maxItems");
		}
		if (primary === "string") {
			allowed.push("enum");
			if (
				node.enum !== undefined &&
				(!Array.isArray(node.enum) ||
					!node.enum.length ||
					node.enum.some((entry) => typeof entry !== "string") ||
					new Set(node.enum).size !== node.enum.length)
			)
				return reject("enum 需要互异的字符串");
		}
	}
	if (node.description !== undefined && typeof node.description !== "string") reject("description 需要字符串");
	const extra = Object.keys(node).find((key) => !allowed.includes(key));
	if (extra) reject(`不支持的字段 ${extra}`);
}

export function prepareOutputSchema(path: string, schema: unknown): { outputSchema: string } | { error: string } {
	try {
		const serialized = JSON.stringify(schema, null, 2);
		validateOutputNode(JSON.parse(serialized), "outputSchema", true);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, serialized);
		return { outputSchema: path };
	} catch (error) {
		// 跳过坏 schema 会把调用方承诺的强约束悄悄降级成自由文本，因此必须在派发前拒绝。
		return {
			error: `outputSchema: 无法准备 ${path}（${error instanceof Error ? error.message : String(error)}）。请检查报告 schema 和运行目录写权限。`,
		};
	}
}
