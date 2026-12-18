/**
 * 编排存储根：为什么不能与 codex-runs 同目录。
 *
 * `runs/` 受 pruneRuns 的 KEEP_RUNS / KEEP_DAYS / MAX_TOTAL_BYTES 清理（core/config.ts）。
 * 一旦把「日志即真相」的 entries 放进去，剪枝会把唯一真相当过期垃圾删掉——那是不可恢复的数据损失。
 *
 * 目录形状：`<AGENT_DIR>/orchestration/<ownerSlug>/`
 * ownerSlug = slug(hostname + "|" + repositoryKey(cwd))。用 hostname+仓库而不是 pid：
 * pid 每次重启都变，会让 kill -9 之后的恢复找不到自己的日志；仓库作用域又能让不同仓库、
 * 不同主机的两个 Pi 会话各用一根，避免 §5.15 说的"共享一根互相踩"。
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { hostname } from "node:os";
import { join } from "node:path";
import { slug } from "../core/shell.js";
import { repositoryKey } from "../core/sys.js";

export const ORCHESTRATION_DIR_ENV = "PI_MULTI_AGENT_ORCHESTRATION_DIR";
export const ORCHESTRATION_SWITCH_ENV = "PI_MULTI_AGENT_ORCHESTRATION";

export function orchestrationOwnerKey(cwd: string): string {
	// cwd 不一定是 git 仓库（数据/报表任务、/tmp 下的临时目录），repositoryKey 会抛；
	// 这种情况下退回 cwd 本身——分根的目的是"不同仓库/目录不撞同一份日志"，非 git 目录同样成立。
	let scope: string;
	try {
		scope = repositoryKey(cwd);
	} catch {
		scope = cwd;
	}
	// 不能只用 slug：它会把长路径截到 24 字符，两个不同仓库可能截成同一个根
	// （实测两个 /tmp/repo-a-* 都变成 win-xxxx-tmp-repo），于是两会话共用一份日志。
	// 前缀供人读，8 位 sha1 供唯一。
	const digest = createHash("sha1").update(`${hostname()}|${scope}`).digest("hex").slice(0, 8);
	return `${slug(`${hostname()}-${scope}`)}-${digest}`;
}

/** 显式 env 优先（测试必须用它，绝不能写真实 ~/.pi）；否则落到 AGENT_DIR 的独立子目录。 */
export function orchestrationRoot(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
	const override = env[ORCHESTRATION_DIR_ENV]?.trim();
	const agentDir = env.PI_AGENT_DIR?.trim() || join(homedir(), ".pi/agent");
	const base = override && override.length > 0 ? override : join(agentDir, "orchestration");
	return override && override.length > 0 ? base : join(base, orchestrationOwnerKey(cwd));
}

/**
 * 显式关（`PI_MULTI_AGENT_ORCHESTRATION=0`）：与"没配置（默认关）"区分开。
 * 提问通道默认开、账本就住在编排日志里，所以它可以在默认关时按需惰性打开端口；
 * 但用户明确写 0 的意图就是"别开"，按需路径也不许绕过。
 */
export function orchestrationForcedOff(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[ORCHESTRATION_SWITCH_ENV] === "0";
}

/** 开关只在显式 "1" 时为真：新行为默认关（AGENTS.md 产品规）。 */
export function orchestrationEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	// 显式 0 = 强制关：用户写 0 的意图就是"别开"，不能因为文件标记还在就又开回来
	if (env[ORCHESTRATION_SWITCH_ENV] === "0") return false;
	if (env[ORCHESTRATION_SWITCH_ENV] === "1") return true;
	// 没有 env 时看持久化标记：用户点过 on 就该记住，不该每次 /reload 又变回未启用
	return hasEnabledFlag(env);
}

/** 按天分目录：`<root>/<YYYY-MM-DD>`。为什么按天：上游 main.jsonl 不压缩，保留期只能靠换根。 */
export function dayKey(now: number = Date.now()): string {
	return new Date(now).toISOString().slice(0, 10);
}

export function orchestrationStorageRoot(cwd: string, now: number = Date.now(), env: NodeJS.ProcessEnv = process.env): string {
	const root = orchestrationRoot(cwd, env);
	// 显式覆盖时**不**再按天分：测试与验收要能精确指到一个空目录，否则每次跑都开新根、旧根还在。
	return env[ORCHESTRATION_DIR_ENV]?.trim() ? root : join(root, dayKey(now));
}

/**
 * 迁移基线：日志第一次启用的时刻。
 *
 * 为什么需要：判"丢写"只能靠时间，而时间窗分不出两种情况——
 * ①有日志之前就存在的历史 run（180+ 条，误报）②日志启用之后双写丢掉的 run（真问题）。
 * 所以在 owner 根写一个基线文件，只有**基线之后**的回执才参与丢写判定。
 */
const BASELINE_FILE = "journal-baseline";

export function ensureBaseline(ownerRoot: string, now: number = Date.now()): number {
	const path = join(ownerRoot, BASELINE_FILE);
	try {
		const parsed = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
		if (Number.isFinite(parsed) && parsed > 0) return parsed;
	} catch {
		/* 还没有基线：下面写一个 */
	}
	try {
		mkdirSync(ownerRoot, { recursive: true });
		writeFileSync(path, `${now}\n`, "utf8");
	} catch {
		/* 写不进去就用本次时间：宁可少量误报，也不能让判据失效 */
	}
	return now;
}

export function readBaseline(ownerRoot: string): number | undefined {
	try {
		const parsed = Number.parseInt(readFileSync(join(ownerRoot, BASELINE_FILE), "utf8").trim(), 10);
		return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
	} catch {
		return undefined;
	}
}

/**
 * 开关的持久化。
 *
 * 为什么需要：`on` 只作用于当前进程，`/reload` 重建扩展后又会变回"未启用"——
 * 用户实测两次都是"我明明开过"。所以把选择落在文件里：存在=想用，删除=不想用。
 * 优先级仍是：环境变量显式 `1` > 文件 > 默认关（环境变量用于一次性/CI 场景）。
 */
const ENABLED_FILE = "enabled";

function agentOrchestrationDir(env: NodeJS.ProcessEnv = process.env): string {
	const agentDir = env.PI_AGENT_DIR?.trim() || join(homedir(), ".pi/agent");
	return join(agentDir, "orchestration");
}

export function hasEnabledFlag(env: NodeJS.ProcessEnv = process.env): boolean {
	try {
		return readFileSync(join(agentOrchestrationDir(env), ENABLED_FILE), "utf8").trim() === "1";
	} catch {
		return false;
	}
}

export function setEnabledFlag(value: boolean, env: NodeJS.ProcessEnv = process.env): void {
	const dir = agentOrchestrationDir(env);
	try {
		if (!value) {
			rmSync(join(dir, ENABLED_FILE), { force: true });
			return;
		}
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, ENABLED_FILE), "1\n", "utf8");
	} catch {
		/* 落盘失败只影响"下次自动开启"，不该让当前会话失败 */
	}
}

/**
 * 已确认的缺口清单（owner 根下的 `acked.json`）。
 *
 * 为什么需要：有些缺口是**已知且不会复发**的历史（例如某次 bug 期间漏写的 run）。
 * 没有出口的话，'磁盘有回执、日志里没有' 会永久挂在体检里，人就会开始忽略整条体检——
 * 那比少一条检查更糟。确认后只影响展示，**不删任何日志**，也不伪造事实。
 */
const ACK_FILE = "acked.json";

export function readAck(ownerRoot: string): Set<string> {
	try {
		const parsed = JSON.parse(readFileSync(join(ownerRoot, ACK_FILE), "utf8")) as unknown;
		return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
	} catch {
		return new Set();
	}
}

export function addAck(ownerRoot: string, ids: readonly string[]): number {
	const merged = new Set([...readAck(ownerRoot), ...ids]);
	try {
		mkdirSync(ownerRoot, { recursive: true });
		writeFileSync(join(ownerRoot, ACK_FILE), `${JSON.stringify([...merged].sort(), null, 2)}\n`, "utf8");
	} catch {
		/* 写不进去只是不能记住确认，不影响判定本身 */
	}
	return merged.size;
}
