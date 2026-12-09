/**
 * 在实际 CLI 派发前按最终方言检查 argv，避免把参数错误算成一次上游失败。
 * 能力来自 capabilities 的 CLI 帮助，显式要求来自委派预检。
 * SDK 参数由各适配器处理，这里的位置规则只约束 CLI。
 */
import { basename } from "node:path";
import { probeAgentCapabilities, type AgentCapabilities } from "./capabilities.js";
import { resolveBin } from "./agents-config.js";
import type { DelegationPreflightOptions } from "./brief-lint.js";
import type { AgentName } from "./types.js";

// cwd、sandbox、附加目录属于 Codex exec 父命令；其余旗标以当前子命令的帮助为准。
const execOnlyFlags = new Set(["-C", "--cd", "-s", "--sandbox", "--add-dir", "-a", "--ask-for-approval"]);

export type ArgvValidation = { ok: true; skipped?: true; reason?: string } | { ok: false; errors: string[] };

export function validateArgv(
	argv: readonly unknown[],
	capabilities: AgentCapabilities,
	dialect: AgentName,
	requiredCapabilities: readonly string[] = [],
): ArgvValidation {
	// 动态参数可能带 null，先报索引才能让派发前拒绝，而不是在字符串操作中抛异常。
	const invalidIndex = argv.findIndex((token) => typeof token !== "string");
	if (invalidIndex !== -1) return { ok: false, errors: [`argv 含非字符串元素：index=${invalidIndex}`] };
	const tokens = argv as readonly string[];
	// 帮助不可用时保留普通旧派发。显式要求的能力需要证据，否则跳过会静默违背调用方要求。
	if (!capabilities.supported) {
		return requiredCapabilities.length
			? { ok: false, errors: [`无法确认 ${requiredCapabilities.join("、")}：${capabilities.reason}`] }
			: { ok: true, skipped: true, reason: capabilities.reason };
	}
	const errors: string[] = [];
	const knownFlags = new Set(
		[capabilities.root, capabilities.exec, ...Object.values(capabilities.subcommands)].flatMap((scope) =>
			Object.keys(scope?.flags ?? {}),
		),
	);
	for (const requirement of requiredCapabilities) {
		if (!(knownFlags.has(requirement) || capabilities.root.commands.includes(requirement))) {
			errors.push(`未探测到必需能力 ${requirement}，请检查 CLI 版本与 --help`);
		}
	}
	let scope = dialect === "codex" ? capabilities.exec : capabilities.root;
	// codex 允许**全局参数出现在 exec 之前**（例如 `-a never exec ...`），
	// 所以既不能假设 tokens[0]==="exec"，也不能把 exec 前的 token 当位置参数。
	const execIndex = dialect === "codex" ? tokens.indexOf("exec") : 0;
	if (dialect === "codex" && (execIndex < 0 || !scope)) errors.push("缺少受支持的 Codex exec 子命令");
	let subcommand: string | undefined;
	let positionalCount = 0;
	let positionalOnly = false;
	for (let index = 0; index < tokens.length; index++) {
		const token = tokens[index];
		// exec 之前的 token 是 codex 的全局参数（如 `-a never`）：对顶层作用域校验，且不算位置参数。
		// `exec` 这个 token 本身也要跳过：它不是位置参数，也不是子命令。
		const beforeExec = dialect === "codex" && index <= execIndex;
		if (!positionalOnly && token === "--") {
			positionalOnly = true;
			continue;
		}
		if (!positionalOnly && token.startsWith("-") && token !== "-") {
			const [flag] = token.split("=", 1);
			const misplaced = Boolean(subcommand && execOnlyFlags.has(flag));
			// 有些开关是 CLI 的**全局参数**（例如 codex 的 -a/--ask-for-approval），
			// 它们的声明只出现在顶层 usage 里。只看子命令作用域会把合法参数判成非法，
			// 所以子命令里找不到时回退到顶层再查一次。
			const arity = beforeExec
				? capabilities.root?.flags[flag]
				: ((misplaced ? capabilities.exec?.flags[flag] : scope?.flags[flag]) ??
					capabilities.root?.flags[flag] ??
					capabilities.exec?.flags[flag]);
			if (misplaced) errors.push(`${flag} 必须放在 ${subcommand} 之前`);
			else if (arity === undefined) errors.push(`${flag} 未出现在 ${subcommand ?? dialect} 的 --help 中`);
			if (arity === 1 && !token.includes("=")) {
				if (index + 1 === tokens.length || /^--?[a-z]/i.test(tokens[index + 1])) errors.push(`${flag} 缺少值`);
				else index++;
			}
			continue;
		}
		if (beforeExec) continue;
		if (!positionalOnly && dialect === "codex" && !subcommand && positionalCount === 0 && (token === "resume" || token === "fork")) {
			subcommand = token;
			scope = capabilities.subcommands[token];
			if (!scope) errors.push(`未探测到子命令 ${token}，请检查 exec --help`);
		} else if (token.trim()) positionalCount++;
	}
	if (positionalCount < (subcommand ? 2 : 1)) {
		errors.push(subcommand ? `${subcommand} 需要会话 ID 和 prompt（stdin 用 -）` : "缺少 prompt（Codex stdin 用 -）");
	}
	return errors.length ? { ok: false, errors } : { ok: true };
}

export async function validateSpawnArgv(
	argv: readonly string[],
	agent: AgentName,
	binPath: string | undefined,
	spec: DelegationPreflightOptions,
	profileTransport?: string,
): Promise<ArgvValidation> {
	const transport = spec.transport ?? profileTransport;
	const unsupported = [
		...(transport === "app-server" ? ["app-server"] : []),
		...(spec.skills?.length ? ["skills 注入"] : []),
		...(spec.mcp?.length ? ["MCP 注入"] : []),
	];
	if (unsupported.length) return { ok: false, errors: [`当前派发入口不支持 ${unsupported.join("、")}，请调整派发要求`] };
	const bin = resolveBin(agent, binPath);
	const probeMode = process.env.PI_MULTI_AGENT_PROBE;
	// 自定义启动器可能把 --version 当普通任务，未经显式启用就探测会产生额外派发。
	const namedCli = bin && ["codex", "qodercli", "qoderclicn"].includes(basename(bin));
	const reason =
		probeMode === "0"
			? "PI_MULTI_AGENT_PROBE=0"
			: !bin
				? `找不到 ${agent} CLI`
				: !namedCli && probeMode !== "1"
					? "自定义 CLI 启动器未自动探测，可设置 PI_MULTI_AGENT_PROBE=1"
					: undefined;
	const capabilities = reason ? { supported: false as const, reason } : await probeAgentCapabilities({ agent, bin: bin! });
	return validateArgv(argv, capabilities, agent, spec.requiredFlags);
}
