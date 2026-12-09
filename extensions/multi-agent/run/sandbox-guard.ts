import { isAbsolute, relative, resolve, sep } from "node:path";

import { isProtectedPath, type PermissionsConfig } from "../core/permissions.js";

export interface WriteScopeResult {
	/** 必须判失败：逃出仓库根 */
	escaped: string[];
	/** 必须判失败：受保护路径 */
	protected: string[];
	/** 仅审计：仓库内但不在白名单 */
	drift: string[];
	permissionExceptions: string[];
}

export type WriteScopeOptions = PermissionsConfig;

export function checkWriteScope(cwd: string, changed: string[], allowed: string[] = [], options: WriteScopeOptions = {}): WriteScopeResult {
	const roots = [resolve(cwd), ...(options.roots ?? []).map((r) => resolve(r))];
	const root = roots[0];
	const allow = new Set(
		allowed.map((p) => p.replace(/:\d+(?:-\d+)?$/, "")).map((p) => relative(root, resolve(root, p)).split(sep).join("/")),
	);
	const out: WriteScopeResult = { escaped: [], protected: [], drift: [], permissionExceptions: [] };
	for (const raw of changed) {
		const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
		// 落在任意一个合法根内就按那个根算相对路径（多根支持）
		const container = roots.find((r) => {
			const rel = relative(r, abs);
			return rel && rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
		});
		if (!container) {
			// 一个根都不在：可能是 escape，也可能只是没声明 roots（多仓库场景）
			out.escaped.push(raw);
			continue;
		}
		const rel = relative(container, abs).split(sep).join("/");
		// relative() 为空串 = 仓库根自身；以 ../ 开头或绝对路径 = 逃逸
		if (isProtectedPath(rel, options)) {
			if (options.protectedAllow?.includes(rel)) out.permissionExceptions.push(raw);
			else {
				out.protected.push(raw);
				continue;
			}
		}
		const inList = [...allow].some((p) => rel === p || (p && rel.startsWith(`${p}/`)));
		if (allow.size && !inList) out.drift.push(raw);
	}
	return out;
}
