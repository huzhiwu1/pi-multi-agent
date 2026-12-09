/**
 * 官方 SDK 的安装与解析：协议传输（sdk-codex / sdk-qoder）比 exec 快，但 SDK 是可选依赖。
 * 用户机器上没装时，我们不该只丢一句"SDK 不可加载"——扩展自己把它装上。
 *
 * 装到哪：`<PI_AGENT_DIR>/sdk`（默认 `~/.pi/agent/sdk`），**不改进用户的仓库**，
 * 也不依赖本扩展被安装在哪。解析顺序：先试裸导入（用户自己装过就用他的），
 * 再从上面这个目录解析。
 *
 * 边界：安装要联网，所以只由显式命令 / 菜单触发，绝不在派发路径里自动跑。
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { AGENT_DIR } from "./config.js";

export type SdkAgent = "codex" | "qoder";

export const SDK_PACKAGES: Record<SdkAgent, string> = {
	codex: "@openai/codex-sdk",
	qoder: "@qoder-ai/qoder-agent-sdk",
};

export function sdkRoot(): string {
	return process.env.PI_AGENT_SDK_DIR ?? join(AGENT_DIR, "sdk");
}

/** 在 `<sdkRoot>/node_modules` 里解析包入口；没装返回 undefined */
export function resolveSdkFromRoot(agent: SdkAgent): string | undefined {
	try {
		const require = createRequire(join(sdkRoot(), "noop.cjs"));
		return require.resolve(SDK_PACKAGES[agent]);
	} catch {
		return undefined;
	}
}

/**
 * 加载 SDK：裸导入优先（用户环境里已装），其次我们自己的安装目录。
 * 两者都没有就抛错，调用方据此退回 exec 并说明原因。
 */
export async function importSdk(agent: SdkAgent): Promise<unknown> {
	const name = SDK_PACKAGES[agent];
	try {
		return await import(name);
	} catch (bareError) {
		const resolved = resolveSdkFromRoot(agent);
		if (!resolved) throw bareError;
		return await import(pathToFileURL(resolved).href);
	}
}

export interface InstallResult {
	ok: boolean;
	detail: string;
}

/**
 * 用 npm 装到 `<sdkRoot>`（`--no-save`：不留 package.json 依赖，纯运行时供给）。
 * 输出只在失败时截尾返回，避免把安装日志塞进会话。
 */
export async function installSdk(agent: SdkAgent, options: { timeoutMs?: number } = {}): Promise<InstallResult> {
	const root = sdkRoot();
	mkdirSync(root, { recursive: true });
	const spec = SDK_PACKAGES[agent];
	const args = ["install", "--no-save", "--no-audit", "--no-fund", "--loglevel=error", "--prefix", root, spec];
	return new Promise<InstallResult>((resolve) => {
		const child = spawn("npm", args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
		let output = "";
		const collect = (chunk: Buffer) => {
			output += chunk.toString();
			if (output.length > 8000) output = output.slice(-8000);
		};
		child.stdout.on("data", collect);
		child.stderr.on("data", collect);
		const timer = setTimeout(() => child.kill("SIGKILL"), options.timeoutMs ?? 180_000);
		child.on("error", (error) => {
			clearTimeout(timer);
			resolve({ ok: false, detail: `无法运行 npm：${error.message}` });
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			if (code === 0 && resolveSdkFromRoot(agent)) return resolve({ ok: true, detail: `${spec} 已安装到 ${root}` });
			if (code === 0) return resolve({ ok: false, detail: `${spec} 安装完成但解析不到入口（${root}）` });
			resolve({ ok: false, detail: output.trim().split(/\r?\n/).slice(-6).join("\n") || `npm 退出码 ${code}` });
		});
	});
}
