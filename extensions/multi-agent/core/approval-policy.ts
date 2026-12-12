/**
 * 审批策略层（B4 第一件）：把「这条命令准不准自动放行」集中成一处可测的纯判定，
 * 与三条传输（exec / sdk / app-server）的协议实现解耦——本模块只产出 verdict，
 * 不参与任何握手或子进程拼装（那是下一件）。
 *
 * 契约边界：
 *  - 开关 PI_MULTI_AGENT_APPROVAL 默认 off。未配置时 decideApproval 永远 deny(approval-off)，
 *    等价今天「没有审批面」的行为：默认必须安全，绝不默认 allow。
 *  - allowlist 与 ask-human 两档**共用同一套分类**（classify），差别只允许体现在回执文案，
 *    不造两套策略——否则两档判定漂移，审计对不上。
 *  - allow-all 档恒 allow（连黑名单也不看：这一档的语义就是用户已把执行权交给 agent），
 *    但调用方仍要逐条进 collector 留痕——放行不许静默（DESIGN-AGENT-FULL-ACCESS 不变量 3）。
 *  - approvalCapability(transport) 回答「这条传输有没有中途审批通道」。exec=false：它一次性
 *    spawn、跑完才回，没有 backchannel。**approvalResponse=false 时调用方必须记 deny(no-backchannel)，
 *    禁止假装「问过人」**——没有通道的「问了」是谎言，会让回执失真、把没批准的命令洗成已批准。
 *  - 回执字段 effectiveApprovalPolicy 只在**非 off** 档写出：off 是默认值，写出来就等于改动默认回执的
 *    字节（有字节级用例锁着），而 off 档也没有任何审批需要归属。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { TransportName } from "../bridge/transport.js";
export type ApprovalPolicy = "off" | "allowlist" | "ask-human" | "allow-all";
/**
 * 判定分类：字面量联合而不是裸 string——回执、用例、审计都按它对齐，
 * 写错一个名字要在编译期报错，而不是在回执里多一个没人认识的字符串。
 */
export type ApprovalCategory =
	| "approval-off"
	| "deny-blacklist"
	| "deny-no-backchannel"
	| "ask-human"
	| "allow-all"
	| "allow-version-probe"
	| "allow-readonly"
	| "allow-package-script";
export type ApprovalVerdict = "allow" | "deny" | "ask-human";

export interface ApprovalDecision {
	verdict: ApprovalVerdict;
	/** 机器可读的判定缘由：off 档恒为 approval-off；黑名单为具体危险动作；其余为放行类别或 not-allowlisted。 */
	reason: string;
	/** 粗分类，便于回执/账本聚合（approval-off / deny-blacklist / allow-* / ask-human）。 */
	category: string;
}

export interface ApprovalRequest {
	command: string;
	/** 该命令将要写入的路径；命中保护区直接 deny。 */
	paths?: readonly string[];
	/** 请求逃出沙箱：即使命令本身在白名单也要人确认（白名单的前提是「在沙箱内」）。 */
	sandboxEscalation?: boolean;
	/** package.json scripts 的查找根；缺省用当前工作目录。 */
	cwd?: string;
}

/**
 * 开关在**调用时**读，不在 import 时定死：测试要先设 env 再判定。
 * 这正是 config.ts 顶部记的教训——模块级常量在 import 时定值，测试里事后设 env 已经太晚。
 *
 * **默认值是 allow-all**（2026-12-12 用户裁决：不给外部 agent 设审批闸门，发挥最大 harness；
 * 判断交回 agent 自己，需要人拍板时它走 blocked/提问通道找 Pi）。
 * 收回去的办法：`PI_MULTI_AGENT_APPROVAL=off`（全拒）或 `=allowlist`（三类白名单）。
 * 非法值仍回落 off —— 配错时不因为"写错了"就悄悄放开。
 */
export function approvalPolicyFromEnv(env: NodeJS.ProcessEnv = process.env): ApprovalPolicy {
	const raw = env.PI_MULTI_AGENT_APPROVAL;
	if (raw === "off" || raw === "allowlist" || raw === "ask-human" || raw === "allow-all") return raw;
	return raw === undefined || raw === "" ? "allow-all" : "off";
}

/** 只读单字命令：无副作用、不写盘。含 shell 元字符的会被前置闸门拦掉，故这里只需认首个 token。 */
export const READONLY_COMMANDS: readonly string[] = ["ls", "pwd", "cat", "head", "tail", "wc", "grep", "rg", "tree", "which", "echo"];
/** 只读 git 子命令：刻意不含 `branch`（`git branch -D` 会删分支），只留纯查询。 */
export const READONLY_GIT_SUBCOMMANDS: readonly string[] = ["status", "diff", "log", "show"];
/** 能跑 package.json scripts 的包管理器；脚本名必须真实登记在 scripts 里才放行。 */
export const SCRIPT_RUNNERS: readonly string[] = ["pnpm", "npm", "yarn"];
/** 保护区路径：命中即 deny，优先级高于任何白名单。 */
export const PROTECTED_PATH_PATTERNS = [/(^|\/)\.git(\/|$)/, /(^|\/)node_modules(\/|$)/, /(^|\/)\.env(\.|$)/] as const;
/** 管道/重定向/串联/命令替换：含其一就无法静态判定真实副作用，一律不自动放行。 */
const SHELL_METACHARACTERS = /[|&;`><]|\$\(|[\n\r]/;

/** 这条传输能否在中途回审批应答。exec 没有 backchannel → false；三条 SDK/服务协议都能回 → true。 */
export function approvalCapability(transport: TransportName): { approvalResponse: boolean } {
	return { approvalResponse: transport !== "exec" };
}

/**
 * 单次审批判定的留痕条目。汇聚到回执的 approvalDecisions 数组里，回答「这次运行里哪些动作被审了、结果如何」。
 * transport 字段让同一份回执能区分"是 SDK 的 canUseTool 判的"还是"app-server 服务端请求判的"。
 */
export interface ApprovalDecisionEntry {
	tool: string;
	command: string;
	verdict: ApprovalVerdict;
	reason: string;
	category: string;
	transport: TransportName;
}

/** 回执里 approvalDecisions 数组的硬上限：超出后丢弃最旧条目，防止无限增长。 */
export const APPROVAL_DECISIONS_LIMIT = 20;

/**
 * 有界收集器：push 到上限后静默丢弃最旧条目（不抛错——运行中抛错会打断派发）。
 * 为什么不用 Ring Buffer：条目数量极少（≤20），Array.shift 的 O(n) 在此规模下无实际开销。
 * 调用方传完整 ApprovalDecisionEntry（含 transport），收集器只负责限界。
 */
export function createApprovalCollector(transport: TransportName): ApprovalDecisionEntry[] {
	const entries: ApprovalDecisionEntry[] = [];
	const nativePush = entries.push.bind(entries);
	// 重写 push 加上限界逻辑；类型签名不变，调用方无感。transport 由工厂闭包提供默认值，
	// 调用方若显式传了 transport 则以传入值为准（覆盖闭包默认）。
	entries.push = ((...items: ApprovalDecisionEntry[]) => {
		for (const item of items) {
			if (entries.length >= APPROVAL_DECISIONS_LIMIT) entries.shift();
			nativePush(item.transport ? item : { ...item, transport });
		}
		return entries.length;
	}) as typeof entries.push;
	return entries;
}

export function decideApproval(request: ApprovalRequest): ApprovalDecision {
	// allow-all 档：恒 allow、reason/category 固定 allow-all。判定不读命令内容（连黑名单也不看），
	// 这一档的语义是"用户已把执行权交给 agent"；逐条留痕由调用方的 collector 负责，不在这里做。
	if (approvalPolicyFromEnv() === "allow-all") return { verdict: "allow", reason: "allow-all", category: "allow-all" };
	// off 是默认档：任何命令都 deny，reason 固定 approval-off（与今天「没有审批面」逐条等价）。
	if (approvalPolicyFromEnv() === "off") return { verdict: "deny", reason: "approval-off", category: "approval-off" };
	// allowlist 与 ask-human 走同一套分类；两档的差异只允许出现在回执文案，不在这里分叉。
	return classify(request);
}

function classify(request: ApprovalRequest): ApprovalDecision {
	const command = request.command.trim();
	// 黑名单优先于白名单：deny-by-default 的硬底，命中危险动作就不再看它像不像只读命令。
	const blocked = matchBlacklist(command, request.paths);
	if (blocked) return { verdict: "deny", reason: blocked, category: "deny-blacklist" };
	// 出沙箱即使命令在白名单也要人确认：白名单的语义前提是「在沙箱内只读/已登记」。
	if (request.sandboxEscalation) return { verdict: "ask-human", reason: "sandbox-escalation", category: "ask-human" };
	// 含 shell 元字符的命令无法静态判定真实副作用（`echo x > /etc/passwd`），降级人确认。
	if (SHELL_METACHARACTERS.test(command)) return { verdict: "ask-human", reason: "shell-metacharacters", category: "ask-human" };
	const allowed = classifyAllowlist(command, request.cwd ?? process.cwd());
	if (allowed) return allowed;
	return { verdict: "ask-human", reason: "not-allowlisted", category: "ask-human" };
}

function classifyAllowlist(command: string, cwd: string): ApprovalDecision | undefined {
	if (isVersionProbe(command)) return { verdict: "allow", reason: "version-probe", category: "allow-version-probe" };
	if (isReadonlyCommand(command)) return { verdict: "allow", reason: "readonly-command", category: "allow-readonly" };
	const script = matchedPackageScript(command, cwd);
	if (script) return { verdict: "allow", reason: `package-script:${script}`, category: "allow-package-script" };
	return undefined;
}

/** `--version` 类探测：严格限定为「<bin> --version」两个 token，避免把 `rm -v` 这类误当探测。 */
function isVersionProbe(command: string): boolean {
	const tokens = command.split(/\s+/);
	return tokens.length === 2 && tokens[1] === "--version";
}

function isReadonlyCommand(command: string): boolean {
	const tokens = command.split(/\s+/);
	if (tokens[0] === "git") {
		if (!READONLY_GIT_SUBCOMMANDS.includes(tokens[1])) return false;
		// 只读子命令也有写文件的选项：`git log --output=<任意路径> --format=<自选内容>`
		// 是文档化行为。带任何选项就不自动放行——宁可多问一次，也别把任意写盘当成只读。
		return !tokens.slice(2).some((token) => token.startsWith("-"));
	}
	return READONLY_COMMANDS.includes(tokens[0]);
}

/** `pnpm test` / `npm run build` / `yarn lint`：脚本名必须真实登记在 package.json 的 scripts 里。 */
function matchedPackageScript(command: string, cwd: string): string | undefined {
	const tokens = command.split(/\s+/);
	if (!SCRIPT_RUNNERS.includes(tokens[0])) return undefined;
	const rest = tokens.slice(1);
	// 只认 `<pm> run <script>` 与 `<pm> test`。裸 `npm install` 即使 package.json 里登记了同名
	// 生命周期脚本也不放行：npm install 会执行**依赖包**的 postinstall（任意代码），
	// 那不是本地 scripts 定义的，白名单判据（"脚本名登记在 package.json"）在这里不成立。
	const isRun = rest[0] === "run";
	if (!isRun && rest[0] !== "test") return undefined;
	if (isRun) rest.shift();
	const script = rest[0];
	if (!script) return undefined;
	return readPackageScripts(cwd).has(script) ? script : undefined;
}

function readPackageScripts(cwd: string): Set<string> {
	try {
		const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as { scripts?: Record<string, unknown> };
		return new Set(Object.keys(pkg.scripts ?? {}));
	} catch {
		// 读不到 package.json 就等于「没有已登记脚本」，自然落到 ask-human，不放行。
		return new Set();
	}
}

/** 黑名单命中返回具体缘由，未命中返回 undefined。 */
function matchBlacklist(command: string, paths?: readonly string[]): string | undefined {
	if (isRecursiveForceRemove(command)) return "rm -rf";
	if (/\bgit\s+push\b/.test(command)) return "git push";
	for (const path of paths ?? []) if (PROTECTED_PATH_PATTERNS.some((re) => re.test(path))) return `protected-path:${path}`;
	return undefined;
}

/** `rm` 的标志位里同时含 r 与 f（-rf / -fr / -r -f / --recursive --force）才算递归强删。 */
function isRecursiveForceRemove(command: string): boolean {
	const tokens = command.split(/\s+/);
	const rmIndex = tokens.indexOf("rm");
	if (rmIndex === -1) return false;
	let recursive = false;
	let force = false;
	for (const token of tokens.slice(rmIndex + 1)) {
		if (!token.startsWith("-") || token === "--") continue;
		if (token.startsWith("--")) {
			if (token === "--recursive") recursive = true;
			else if (token === "--force") force = true;
			continue;
		}
		if (token.includes("r")) recursive = true;
		if (token.includes("f")) force = true;
	}
	return recursive && force;
}
