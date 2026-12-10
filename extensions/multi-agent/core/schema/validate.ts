import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import staticSchema from "./config.schema.json" with { type: "json" };
import { validatePermissions, type PermissionsConfig } from "../permissions.js";
// 为什么用 readFileSync 而不是 `import ... with { type: "json" }`：
// JSON import 会被 jiti/打包器的模块缓存按路径缓存住，**扩展升级后 `/reload` 仍读到旧 schema**——
// 实测两次：新增的 `questions` / `reportTool` 被当成"未知键"，用户以为是自己配错了。
// 读文件 + JSON.parse 每次进程启动都是最新内容，代价可忽略（一次 3KB 读）。
function loadSchema(): ConfigSchema {
	const path = join(dirname(fileURLToPath(import.meta.url)), "config.schema.json");
	try {
		// 运行时从磁盘读：扩展升级后 `/reload` 就能拿到新键（模块缓存不会钉住它）。
		return JSON.parse(readFileSync(path, "utf8")) as ConfigSchema;
	} catch {
		// 测试产物只编译 .ts、不带 .json：这种情况下退回静态 import（构建期已解析）。
		return staticSchema as ConfigSchema;
	}
}
const configSchema = loadSchema();

export interface ConfigSchema {
	type?: string;
	required?: readonly string[];
	properties?: Readonly<Record<string, ConfigSchema>>;
	additionalProperties?: boolean | ConfigSchema;
	enum?: readonly unknown[];
	items?: ConfigSchema;
}

function matchesType(value: unknown, type: string): boolean {
	switch (type) {
		case "object":
			return value !== null && typeof value === "object" && !Array.isArray(value);
		case "array":
			return Array.isArray(value);
		case "null":
			return value === null;
		case "integer":
			return Number.isInteger(value);
		case "positive integer":
			return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
		case "non-empty string":
			return typeof value === "string" && value.trim().length > 0;
		default:
			return typeof value === type;
	}
}

export function validateConfig(value: unknown, schema: ConfigSchema = configSchema): { errors: string[]; warnings: string[] } {
	const errors: string[] = [];
	const warnings: string[] = [];
	const visit = (input: unknown, rule: ConfigSchema, path: string) => {
		const issue = (expected: string, actual: unknown) => `${path || "$"}: 期望 ${expected}，实际 ${JSON.stringify(actual) ?? "缺失"}`;
		if (rule.type && !matchesType(input, rule.type)) {
			errors.push(issue(rule.type, input));
			return;
		}
		if (rule.enum && !rule.enum.includes(input)) errors.push(issue(rule.enum.join(" | "), input));
		if (Array.isArray(input) && rule.items) {
			const items = rule.items;
			input.forEach((item, index) => visit(item, items, `${path}[${index}]`));
		}
		if (!matchesType(input, "object")) return;
		const object = input as Record<string, unknown>;
		for (const key of rule.required ?? []) {
			if (!Object.hasOwn(object, key)) errors.push(`${path ? path + "." : ""}${key}: 期望必填字段，实际缺失`);
		}
		for (const [key, entry] of Object.entries(object)) {
			const childPath = path ? `${path}.${key}` : key;
			if (rule.properties && Object.hasOwn(rule.properties, key)) visit(entry, rule.properties[key], childPath);
			else if (typeof rule.additionalProperties === "object") visit(entry, rule.additionalProperties, childPath);
			else if (rule.additionalProperties === false) {
				// 顶层未知键只警告不拦（前向兼容）：常见成因不是用户写错，而是**扩展升级后新增了配置项，
				// 而在跑的会话仍拿着旧 schema**（实测 `questions`、`reportTool` 都这样吓过人一跳）。
				(path ? errors : warnings).push(
					`${childPath}: 本会话的配置 schema 不认识这个键（值 ${JSON.stringify(entry)}）。可能是扩展版本较新：重启会话即生效；若确认是笔误请删掉它。`,
				);
			}
		}
	};
	visit(value, schema, "");
	// Validate relations only after the schema has checked the input shapes.
	if (!errors.length && schema === configSchema) {
		const permissions = (value as { permissions?: PermissionsConfig }).permissions;
		if (permissions) errors.push(...validatePermissions(permissions));
	}
	return { errors, warnings };
}
