/**
 * qoder daemon 的启动环境与"复用键"指纹。
 *
 * 为什么单独成文件：这三段决定**两个 profile 会不会共用同一个 daemon**，一旦写错就是
 * "换了账户却还在用旧 token 的 daemon"这类难查故障；同时 sdk-qoder.ts 已达 eslint 行数上限，
 * 抽出来也让这段能被独立用例守住（顺序、密钥不外泄）。
 *
 * 边界：只做字符串与哈希，不读文件、不起进程。
 */
import { createHash } from "node:crypto";
import { delimiter, dirname } from "node:path";
import type { QoderRunOptions } from "./sdk-qoder.js";

/**
 * daemon 级环境：configDir 是显式声明的隔离根，优先级最高（先铺继承项，再盖 envExtra，最后压 configDir）。
 * 反过来的顺序会让调用方传一个同名环境变量就悄悄换掉隔离目录——事后极难查。
 *
 * PATH 用 dirname(process.execPath) 打头是反直觉但必要：Pi 自己的 PATH 里未必有 node，
 * 用"Pi 正在用的那个 node 的目录"兜底，`node scripts/*.mjs` 才一定可解（P1 探针：node -v 127）。
 * 只传 PATH/HOME/LANG + 调用方自己的 envExtra，不整包 process.env——避免把 Pi 的其它密钥带进 agent。
 */
export function daemonEnv(options: QoderRunOptions): Record<string, string> {
	const home = process.env.HOME ?? process.env.USERPROFILE;
	const inherited: Record<string, string> = {};
	if (process.env.PATH) inherited.PATH = `${dirname(process.execPath)}${delimiter}${process.env.PATH}`;
	if (home) inherited.HOME = home;
	if (process.env.LANG) inherited.LANG = process.env.LANG;
	return { ...inherited, ...(options.envExtra ?? {}), ...(options.configDir ? { QODERCN_CONFIG_DIR: options.configDir } : {}) };
}

/**
 * 凭据指纹：daemon 只能绑定一份 token，而 token 可能在同一个 profile 下被换掉。
 * 用 sha256 前 8 位做键的后缀——足够区分，也不会把 token 写进任何地方。
 */
export function credentialFingerprint(options: QoderRunOptions): string {
	const token = options.envExtra?.QODERCN_PERSONAL_ACCESS_TOKEN ?? options.envExtra?.QODER_PERSONAL_ACCESS_TOKEN ?? "";
	return token ? createHash("sha256").update(token).digest("hex").slice(0, 8) : "notoken";
}

/**
 * env 指纹：daemon 只在首启时吃 env，复用键必须感知 PATH/HOME 变化——否则换 node 版本
 * 或换 HOME 后仍会连上绑着旧 env 的 daemon（E1 分支）。sha1 前 8 位足够区分，
 * 也不会把完整 env 写进任何地方。
 */
export function envFingerprint(options: QoderRunOptions): string {
	const env = daemonEnv(options);
	return createHash("sha1")
		.update(`${env.PATH ?? ""}|${env.HOME ?? ""}`)
		.digest("hex")
		.slice(0, 8);
}
