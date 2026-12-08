import { spawnSync } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { checkAgentsConfig, resolveBriefLimits, type BriefLimits } from "./agents-config.js";
import { DEFAULT_BRIEF_LIMITS, MAX_EXCERPT_FILES, MAX_EXCERPT_LINES } from "./config.js";
import { isGitRepo } from "./shell.js";
import { validateConfig, type ConfigSchema } from "./schema/validate.js";
import type { TaskSpec } from "./types.js";

export interface DelegationPreflightOptions {
	allowNonGit?: boolean;
	transport?: "exec" | "app-server";
	skills?: string[];
	mcp?: string[];
	requiredFlags?: string[];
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

export function lintDelegationBrief(
	spec: TaskSpec & DelegationPreflightOptions, baseCwd: string, limits: BriefLimits = DEFAULT_BRIEF_LIMITS,
): { ok: boolean; errors: BriefDiagnostic[]; warnings: BriefDiagnostic[] } {
	const errors: BriefDiagnostic[] = [];
	const warnings: BriefDiagnostic[] = [];
	const cwd = resolve(baseCwd, spec.answer?.worktree ?? spec.cwd ?? ".");
	try {
		if (!statSync(cwd).isDirectory()) throw new Error("不是目录");
		accessSync(cwd, constants.R_OK | constants.X_OK);
	} catch {
		return { ok: false, errors: [{ field: "cwd", message: `${cwd} 不是可访问目录，请指定有效的工作目录` }], warnings };
	}
	if (!isGitRepo(cwd)) {
		(spec.allowNonGit === false ? errors : warnings).push({
			field: "cwd", message: `${cwd} 不在 Git 仓库中，请改用仓库目录或设置 allowNonGit:true`,
		});
	}

	let filesBytes = 0;
	const files = new Set<string>();
	for (const [index, entry] of (spec.files ?? []).entries()) {
		const range = entry.match(/^([^:]+):(\d+)(?:-(\d+))?$/);
		const path = resolve(cwd, range?.[1] ?? entry);
		try {
			const stat = statSync(path);
			if (!stat.isFile()) throw new Error("不是文件");
			accessSync(path, constants.R_OK);
			files.add(realpathSync(path));
			if (index < Math.min(MAX_EXCERPT_FILES, limits.maxFiles) && stat.size <= 256 * 1024) {
				const start = Math.max(Number(range?.[2] ?? 1), 1);
				const end = range?.[3] ? Number(range[3]) : start + MAX_EXCERPT_LINES - 1;
				filesBytes += Buffer.byteLength(readFileSync(path, "utf8").split("\n").slice(start - 1, end).join("\n"));
			}
		} catch {
			errors.push({ field: `files[${index}]`, message: `${entry} 不存在或不可读，请修正路径或移除此项` });
		}
	}

	for (const [index, entry] of (spec.creates ?? []).entries()) {
		const field = `creates[${index}]`;
		const path = resolve(cwd, entry);
		try {
			if (existingParent(path) === path) {
				errors.push({ field, message: `${entry} 已存在于工作区，改用 files 或换路径` });
				continue;
			}
			const parent = existingParent(dirname(path));
			const destination = join(realpathSync(parent), path.slice(parent.length));
			if ([...files].some(file => destination === file || destination.startsWith(file + sep) || file.startsWith(destination + sep))) {
				errors.push({ field, message: `${entry} 与 files 重叠，请更换 creates 路径` });
				continue;
			}
			if (!statSync(parent).isDirectory()) throw new Error("父路径不是目录");
			accessSync(parent, constants.W_OK | constants.X_OK);
		} catch {
			errors.push({ field, message: `${entry} 的父目录不可写，请选择可写目录` });
		}
	}

	if (spec.verify?.trim()) {
		const shellOptions = { cwd, timeout: 1000, env: { ...process.env, BASH_ENV: "" } };
		const parse = spawnSync("bash", ["--noprofile", "--norc", "-n"], { ...shellOptions, input: spec.verify });
		const command = spec.verify.trim().match(/^([\w./-]+)(?=\s|$)/)?.[1];
		if (parse.status !== 0) {
			errors.push({ field: "verify", message: `命令无法解析，请检查引号和 Shell 语法（${spec.verify}）` });
		} else if (command && spawnSync("bash", ["--noprofile", "--norc", "-c", 'command -v -- "$1"', "verify", command], shellOptions).status !== 0) {
			errors.push({ field: "verify", message: `找不到命令 ${command}，请修正命令或配置 PATH` });
		}
	}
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
	if (errors.length) return { errors, warnings };
	const limits = resolveBriefLimits(config);
	for (const spec of specs) {
		const result = lintDelegationBrief({ ...spec, cwd: spec.cwd ?? chainCwd }, baseCwd, limits);
		const format = ({ field, message }: BriefDiagnostic) => `${spec.name ?? "delegate"} ${field}: ${message}`;
		errors.push(...result.errors.map(format));
		warnings.push(...result.warnings.map(format));
	}
	return { errors, warnings };
}


const outputPropertySchema: ConfigSchema = {
	type: "object",
	required: ["type"],
	properties: {
		type: { enum: ["string", "array"] },
		description: { type: "string" },
		enum: { type: "array", items: { type: "string" } },
		items: { type: "object", required: ["type"], properties: { type: { enum: ["string"] } }, additionalProperties: false },
	},
	additionalProperties: false,
};

export function prepareOutputSchema(path: string, schema: unknown): { outputSchema: string } | { error: string } {
	try {
		const serialized = JSON.stringify(schema, null, 2);
		const shape = JSON.parse(serialized);
		const { errors } = validateConfig(shape, {
			type: "object",
			required: ["type", "additionalProperties", "required", "properties"],
			properties: {
				type: { enum: ["object"] },
				additionalProperties: { enum: [false] },
				required: { type: "array", items: { type: "non-empty string" } },
				properties: { type: "object", additionalProperties: outputPropertySchema },
			},
			additionalProperties: false,
		});
		if (errors.length) throw new Error(errors.join("；"));
		const required = new Set(shape.required);
		const keys = Object.keys(shape.properties);
		if (!keys.length || required.size !== shape.required.length || required.size !== keys.length || keys.some(key => !required.has(key))) {
			throw new Error("required 必须恰好列出所有 properties 字段");
		}
		for (const [key, property] of Object.entries(shape.properties as Record<string, { type: string; items?: unknown; enum?: string[] }>)) {
			if ((property.type === "array") !== Boolean(property.items) ||
				(property.enum && (property.type !== "string" || !property.enum.length || new Set(property.enum).size !== property.enum.length))) {
				throw new Error(`properties.${key} 的 items 或 enum 与类型不符`);
			}
		}
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, serialized);
		return { outputSchema: path };
	} catch (error) {
		return { error: `outputSchema: 无法准备 ${path}（${error instanceof Error ? error.message : String(error)}）。请检查报告 schema 和运行目录写权限。` };
	}
}
