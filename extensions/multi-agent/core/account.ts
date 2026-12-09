/**
 * 账户身份的单一来源：`<configDir>/.auth/user` 是加密二进制，读不出人话，
 * 只有 CLI 自己的 `status` 会给出 Username / Email。多账户机子上"这个 profile 是谁的"
 * 必须能直接回答，否则用户没法判断该把哪个 PAT 写给哪个目录（写错就是拿别人的额度跑）。
 *
 * 边界：本模块只做只读探测，不写任何凭据；调用方负责缓存，不要放进热路径。
 */
import { spawnSync } from "node:child_process";

export interface AccountIdentity {
	name?: string;
	email?: string;
}

/**
 * 超时给到 20s：`status` 会校验登录态，公司网下偶尔要两三秒。
 * 探测失败一律返回空对象——身份是"锦上添花"，不能因为它挡住配置流程。
 */
export function readAccountIdentity(bin: string, configDir?: string, env?: NodeJS.ProcessEnv): AccountIdentity {
	const args = configDir ? ["--config-dir", configDir, "status"] : ["status"];
	try {
		const result = spawnSync(bin, args, { encoding: "utf8", timeout: 20_000, env });
		const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
		const name = output.match(/^\s*Username:\s*(.+)$/m)?.[1]?.trim();
		const email = output.match(/^\s*Email:\s*(.+)$/m)?.[1]?.trim();
		return { ...(name ? { name } : {}), ...(email ? { email } : {}) };
	} catch {
		return {};
	}
}

/** 状态表/选择框用的一行身份：名字或缺省时退回邮箱，都没有就什么都不加 */
export function identityText(identity: AccountIdentity): string {
	if (identity.name && identity.email) return `${identity.name} · ${identity.email}`;
	return identity.name ?? identity.email ?? "";
}
