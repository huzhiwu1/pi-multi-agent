/**
 * 每个仓库（按 cwd 归一）上一次 verify 的用例总数，用来发现"用例悄悄变少"。
 *
 * 为什么存磁盘而不只在内存：塌陷往往跨会话发生（今天 549、明天换了个解释器变 480），
 * 内存基线只能比出"同一会话内"的变化，等于抓不到这类事故。
 *
 * 边界：只记数量与时间戳，不存输出；读失败就当没有基线（绝不因为台账坏了拦住派发）。
 */
import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AGENT_DIR } from "../core/config.js";
import { atomicJson } from "../core/sys.js";

export interface VerifyCount {
	count: number;
	at: number;
	/** 当时的 verify 命令：命令变了就不该拿旧数字比（换测试目标不是塌陷） */
	command?: string;
}

const FILE = join(AGENT_DIR, "verify-baseline.json");

function load(): Record<string, VerifyCount> {
	try {
		return JSON.parse(readFileSync(FILE, "utf8")) as Record<string, VerifyCount>;
	} catch {
		return {};
	}
}

export function readVerifyBaseline(cwd: string): VerifyCount | undefined {
	return load()[cwd];
}

export function saveVerifyBaseline(cwd: string, entry: VerifyCount): void {
	try {
		const all = load();
		all[cwd] = entry;
		mkdirSync(dirname(FILE), { recursive: true });
		atomicJson(FILE, all);
	} catch {
		/* 台账写失败不影响派发 */
	}
}
