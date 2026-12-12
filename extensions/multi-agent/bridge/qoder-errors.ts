/**
 * 把 qoder 上游的失败原因拼成一行**可操作**的文本。
 *
 * 为什么需要：SDK 只给 `terminal_reason` 代号（如 `auth_required`），用户看到它无从下手——
 * 不知道是没登录、PAT 过期还是账户被停。上游 `errors` 数组里才有 "token expired" 这类信息。
 * codex 侧本来就从 `turn.error.message` 拿到具体原因，本文件把两侧的粒度拉齐。
 *
 * 边界（安全）：只截前 200 字、压平换行；**不整段落盘**——上游错误可能带请求头片段。
 */
export function withUpstreamDetail(reason: string | undefined, errors: unknown): string | undefined {
	const flat = Array.isArray(errors)
		? errors
				.map((item) => (typeof item === "string" ? item : JSON.stringify(item)))
				.join("; ")
				.replace(/\s+/g, " ")
				.slice(0, 200)
		: typeof errors === "string"
			? errors.replace(/\s+/g, " ").slice(0, 200)
			: "";
	// 认证类错误单独补一句该跑哪条命令：这类占实际失败的大多数，且用户最容易卡住。
	const hint = /auth|login|token|credential/i.test(`${reason ?? ""} ${flat}`)
		? "（修复：/agent setup 重新登录该账户，或 `/agent profile` 换成已登录的账户）"
		: "";
	if (!flat) return reason === undefined ? undefined : `${reason}${hint}`;
	return `${reason ?? "failed"}: ${flat}${hint}`;
}
