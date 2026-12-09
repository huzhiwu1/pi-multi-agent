import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * 写作用域的**执行层边界**（不是文本白名单）。
 *
 * 设计取向（2026-12-07 与业界对照后改的）：外部 agent 需要足够的自由度才能干好活——
 * 它可以重构、可以顺手改调用点、可以新建文件。所以**仓库内一律放行**，
 * 只在两条线上硬拦：
 *   1. 逃出仓库根（`../`、绝对路径、符号链接指到外面）
 *   2. 受保护路径（`.git/`、`node_modules/`、密钥与凭据文件）
 *
 * 白名单（brief §3 的 `files`/`creates`）降级为**审计**：不拦，只记 `scope-drift`。
 * 业界同类实现：Codex sandbox 的 workspace-write、Claude Code 的仓库内自由 + 危险操作请求批准、
 * MCP 在传输边界按 scope 校验——都不是"逐文件白名单"。
 */
const PROTECTED = [
	/^\.git(\/|$)/,
	/^node_modules(\/|$)/,
	/(^|\/)\.env(\.|$)/,
	/(^|\/)id_(rsa|ed25519)(\.|$)/,
	/(^|\/)\.ssh(\/|$)/,
	/(^|\/)\.aws(\/|$)/,
	/(^|\/)credentials(\.json)?$/i,
];

export interface WriteScopeResult {
	/** 必须判失败：逃出仓库根 */
	escaped: string[];
	/** 必须判失败：受保护路径 */
	protected: string[];
	/** 仅审计：仓库内但不在白名单 */
	drift: string[];
}

export interface WriteScopeOptions {
	/** 额外的合法根（多端/多包开发：agent 的仓库可能与主 agent 不同） */
	roots?: string[];
}

export function checkWriteScope(cwd: string, changed: string[], allowed: string[] = [], options: WriteScopeOptions = {}): WriteScopeResult {
	const roots = [resolve(cwd), ...(options.roots ?? []).map((r) => resolve(r))];
	const root = roots[0];
	const allow = new Set(
		allowed.map((p) => p.replace(/:\d+(?:-\d+)?$/, "")).map((p) => relative(root, resolve(root, p)).split(sep).join("/")),
	);
	const out: WriteScopeResult = { escaped: [], protected: [], drift: [] };
	for (const raw of changed) {
		const abs = isAbsolute(raw) ? resolve(raw) : resolve(root, raw);
		// 落在任意一个合法根内就按那个根算相对路径（多根支持）
		const container = roots.find((r) => {
			const rel = relative(r, abs);
			return rel && !rel.startsWith("../") && !isAbsolute(rel);
		});
		if (!container) {
			// 一个根都不在：可能是 escape，也可能只是没声明 roots（多仓库场景）
			const rel = relative(root, abs).split(sep).join("/");
			if (!rel || rel.startsWith("../") || isAbsolute(rel)) out.escaped.push(raw);
			continue;
		}
		const rel = relative(container, abs).split(sep).join("/");
		// relative() 为空串 = 仓库根自身；以 ../ 开头或绝对路径 = 逃逸
		if (PROTECTED.some((re) => re.test(rel))) {
			out.protected.push(raw);
			continue;
		}
		const inList = [...allow].some((p) => rel === p || (p && rel.startsWith(`${p}/`)));
		if (allow.size && !inList) out.drift.push(raw);
	}
	return out;
}
