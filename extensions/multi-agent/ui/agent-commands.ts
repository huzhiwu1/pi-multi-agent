import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AgentName, ExtensionState } from "../core/types.js";
import {
	describeAgentModel,
	discoverBins,
	execOk,
	loadAgentsConfig,
	resolveBin,
	saveAgentModel,
	saveAgentsBin,
	saveAgentsConfig,
} from "../core/agents-config.js";
import { join, resolve } from "node:path";
import { identityText, readAccountIdentity } from "../core/account.js";
import { checkEffort } from "../core/model-catalog.js";
import { describeMemory } from "../core/memory-scan.js";
import { findOrphanDaemons, reapOrphanDaemonsConfirming } from "../core/reap-daemons.js";
import { PROVIDERS } from "../core/providers.js";
import { runModelFlow } from "./model-flow.js";
import { getMaxParallel, setMaxParallel } from "../core/config.js";
import { homedir } from "node:os";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";

import { registerSetupCommand } from "./setup.js";

/**
 * 档位校验：**只信 CLI 自己报的集合**。探测不到就放行（`known:false`）——
 * 本项目不维护白名单，拦住用户写一个"我们没探测到但 CLI 支持"的值，比让 CLI 自己报错更糟。
 */
function effortVerdict(
	agent: string,
	options: { bin?: string; configDir?: string },
	effort: string,
): { ok: boolean; known: boolean; allowed: string[] } {
	const provider = PROVIDERS.find((entry) => entry.agent === agent);
	const allowed = provider?.effortsFor?.({ bin: options.bin ?? provider.bin, configDir: options.configDir, env: process.env }) ?? [];
	return { ...checkEffort(allowed, effort), allowed };
}

export function registerAgentCommands(pi: ExtensionAPI, state: ExtensionState) {
	registerParallelCommand(pi, state);
	registerCleanupCommand(pi);
	registerSetupCommand(pi);
	pi.registerCommand("agent-bin", {
		description: "查看/保存外部 agent 的二进制路径：/agent-bin [codex|qoder] [--detect | <绝对路径>]",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const [who, ...rest] = raw.split(/\s+/);
			const agent: AgentName = who === "qoder" ? "qoder" : "codex";
			const arg = rest.join(" ").trim();
			const cands = discoverBins(agent);

			if (!arg) {
				const cur = resolveBin(agent);
				return ctx.ui.notify(
					[
						`${agent} 当前解析到：${cur ?? "（未找到）"}`,
						cands.length ? `探测到的候选：\n${cands.map((c) => `  ${c}`).join("\n")}` : "PATH 与常见目录都没找到",
						`改默认：/agent-bin ${agent} <绝对路径>　或　设 ${agent === "qoder" ? "PI_QODER_BIN" : "PI_CODEX_BIN"}`,
					].join("\n"),
					cur ? "info" : "warning",
				);
			}

			// --detect：从候选里挑第一个可执行的存下来
			if (arg === "--detect") {
				const first = cands.map((c) => c.replace(/\s*\(.*\)$/, "")).find((c) => execOk(c));
				if (!first) return ctx.ui.notify(`没探测到可执行的 ${agent} CLI；装好后用 /agent-bin ${agent} <路径>`, "warning");
				saveAgentsBin(agent, first);
				return ctx.ui.notify(`已保存 ${agent} → ${first}（写入 ~/.pi/agent/agents.json）`, "info");
			}

			const abs = resolve(arg);
			if (!execOk(abs))
				return ctx.ui.notify(`不可执行或不存在：${abs}\n（要么路径不对，要么没 +x；WSL 下注意别给 Windows 盘符路径）`, "warning");
			saveAgentsBin(agent, abs);
			ctx.ui.notify(`已保存 ${agent} → ${abs}（下次自动用它，不用再填）`, "info");
		},
	});

	pi.registerCommand("agent-profile", {
		description:
			"管理外部 agent 实例/账户：list | use <名> | add <名> <codex|qoder> [--config-dir D] [--bin P] [--model M] | rm <名> | detect [--save]",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const [sub = "list", ...rest] = raw.split(/\s+/);
			const cfg = loadAgentsConfig();
			const profiles = (cfg.profiles ??= {});
			const flag = (k: string) => {
				const m = raw.match(new RegExp(`--${k}\\s+(\\S+)`));
				return m?.[1];
			};

			if (sub === "list") {
				const names = Object.keys(profiles);
				const rows = names.length
					? names.map((n) => {
							const pf = profiles[n];
							const star = cfg.defaults?.[pf.agent] === n ? " ★" : "";
							// 账户名必须显示：qoder-agent 这种名字判断不出是谁的账户，写错 PAT 就是拿别人的额度跑
							const who =
								pf.label ??
								(pf.agent === "qoder"
									? identityText(readAccountIdentity(resolveBin("qoder") ?? "qoderclicn", pf.configDir))
									: "");
							const bits = [
								pf.agent,
								who ? `名字=${who}` : "",
								pf.bin ? `bin=${pf.bin}` : "bin=自动发现",
								pf.configDir ? `config=${pf.configDir}` : "",
								pf.model ? `model=${pf.model}` : "",
								pf.effort ? `effort=${pf.effort}` : "",
								(pf as { contextWindow?: number }).contextWindow
									? `ctx=${(pf as { contextWindow?: number }).contextWindow}`
									: "",
							].filter(Boolean);
							return `  ${n}${star}  ${bits.join(" · ")}`;
						})
					: ["  （还没注册 profile——现在直接用运行时发现出来的 CLI）"];
				return ctx.ui.notify(
					[
						"profiles（存在 ~/.pi/agent/agents.json）★=该 agent 的默认：",
						...rows,
						"",
						`默认：codex=${cfg.defaults?.codex ?? "-"}　qoder=${cfg.defaults?.qoder ?? "-"}`,
						"日常不用记这些子命令：直接 /agent-setup（无参数）走菜单。",
						"用法：/agent-profile add qwen-a qoder --config-dir ~/qoder/a --model dfmodel --effort high",
						"　　　/agent-profile set qoder-be --model dmodel --effort high　（改已注册 profile，保留 label/bin/configDir）",
						"　　　/agent-profile detect --save　（扫 ~ 下带 .auth 的 qoder 目录）",
					].join("\n"),
					"info",
				);
			}

			if (sub === "detect") {
				// 真实布局：默认账户在 ~/.qoder-cn；多账户在 ~/.qoder-cn-profiles/<名>
				// 每个目录的凭据在 .auth/user（一个目录 = 一个身份）
				const home = homedir();
				// .auth/user 是加密二进制，不能直接读 → 用 CLI 自己的 status 查身份
				const whoIs = (dir: string): string => {
					const bin = resolveBin("qoder");
					if (!bin) return "";
					try {
						const r = spawnSync(bin, ["--config-dir", dir, "status"], { encoding: "utf8", timeout: 20000 });
						const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
						const m = out.match(/Username:\s*(.+)/);
						return m ? m[1].trim() : "";
					} catch {
						return "";
					}
				};
				const cands: { dir: string; name: string; label: string }[] = [];
				const push = (dir: string, name: string) => {
					if (cands.some((c) => c.dir === dir)) return;
					cands.push({ dir, name, label: whoIs(dir) });
				};
				if (existsSync(join(home, ".qoder-cn/.auth/user"))) push(join(home, ".qoder-cn"), "qoder-fe");
				try {
					const profRoot = join(home, ".qoder-cn-profiles");
					for (const d of readdirSync(profRoot) as string[]) {
						const dir = join(profRoot, d);
						if (existsSync(join(dir, ".auth/user"))) push(dir, `qoder-${d}`);
					}
				} catch {
					/* 公司机才有这个布局 */
				}
				try {
					for (const d of readdirSync(home) as string[]) {
						if (/^\.qoder/i.test(d) && existsSync(join(home, d, ".auth/user")))
							push(join(home, d), `qoder-${d.replace(/^\.qoder-?/, "") || "default"}`);
					}
				} catch {
					/* ignore */
				}
				if (!cands.length)
					return ctx.ui.notify(
						"没扫到带登录态的 qoder 目录（可以 /agent-profile add <名> qoder --config-dir <目录> 手填）",
						"warning",
					);
				if (!raw.includes("--save")) {
					return ctx.ui.notify(
						`扫到这些已登录的账户目录：\n${cands.map((c) => `  ${c.name}  ${c.dir}${c.label ? `  (${c.label})` : ""}`).join("\n")}\n确认后加 --save 注册（名字取自目录名：qoder-fe / qoder-be / qoder-agent）`,
						"info",
					);
				}
				const added: string[] = [];
				for (const c of cands) {
					if (!profiles[c.name]) profiles[c.name] = { agent: "qoder", configDir: c.dir, label: c.label || undefined };
					added.push(`${c.name} → ${c.dir}${c.label ? ` (${c.label})` : ""}`);
				}
				const firstQoder = added.length ? cands[0].name : undefined;
				cfg.defaults = { ...(cfg.defaults ?? {}), qoder: cfg.defaults?.qoder ?? firstQoder };
				saveAgentsConfig(cfg);
				return ctx.ui.notify(`已注册：\n${added.join("\n")}`, "info");
			}

			if (sub === "set") {
				// 只改已注册 profile 的单个字段：不整条重写，避免丢 label / configDir
				const name = rest[0];
				const pf = name ? profiles[name] : undefined;
				if (!pf) return ctx.ui.notify(`没有 profile "${name ?? ""}"；先 /agent-profile list`, "warning");
				const model = flag("model"),
					effort = flag("effort"),
					binPath = flag("bin"),
					configDir = flag("config-dir") ?? flag("config");
				const ctxRaw = flag("context-window");
				const clearModel = raw.includes("--clear-model"),
					clearEffort = raw.includes("--clear-effort");
				if (effort) {
					const verdict = effortVerdict(pf.agent, { bin: pf.bin, configDir: pf.configDir }, effort);
					if (!verdict.ok)
						return ctx.ui.notify(`思考强度 ${effort} 不合法（${pf.agent} 可选：${verdict.allowed.join(" | ")}）`, "warning");
				}
				if (ctxRaw !== undefined) {
					const n = Number(ctxRaw);
					// CLI 只收正整数：`1m` 之类会在派发时才报错，这里提前拦
					if (!Number.isInteger(n) || n <= 0)
						return ctx.ui.notify("--context-window 必须是正整数 tokens（例如 1000000）", "warning");
				}
				if (
					!model &&
					!effort &&
					!binPath &&
					!configDir &&
					ctxRaw === undefined &&
					!clearModel &&
					!clearEffort &&
					!raw.includes("--clear-context")
				)
					return ctx.ui.notify(
						`用法：/agent-profile set ${name} [--model M] [--effort high] [--context-window N] [--bin 路径] [--config-dir 目录] [--clear-model] [--clear-effort] [--clear-context]`,
						"warning",
					);
				if (model) pf.model = model;
				if (effort) pf.effort = effort;
				if (binPath) pf.bin = resolve(binPath);
				if (configDir) pf.configDir = configDir;
				if (clearModel) delete pf.model;
				if (clearEffort) delete pf.effort;
				if (ctxRaw !== undefined) pf.contextWindow = Number(ctxRaw);
				if (raw.includes("--clear-context")) delete pf.contextWindow;
				saveAgentsConfig(cfg);
				const bits = [
					pf.model ? `model=${pf.model}` : "model=未设",
					pf.effort ? `effort=${pf.effort}` : "effort=未设",
					pf.contextWindow ? `ctx=${pf.contextWindow}` : "ctx=未设",
				];
				return ctx.ui.notify(`已更新 ${name}（${pf.agent}）：${bits.join(" · ")}`, "info");
			}

			if (sub === "use") {
				const name = rest[0];
				const pf = name ? profiles[name] : undefined;
				if (!pf) return ctx.ui.notify(`没有 profile "${name ?? ""}"；先 /agent-profile list`, "warning");
				cfg.defaults = { ...(cfg.defaults ?? {}), [pf.agent]: name };
				saveAgentsConfig(cfg);
				return ctx.ui.notify(`默认 ${pf.agent} → ${name}（之后 delegate 不传 profile 就用它）`, "info");
			}

			if (sub === "rm") {
				const name = rest[0];
				if (!name || !profiles[name]) return ctx.ui.notify(`没有 profile "${name ?? ""}"`, "warning");
				delete profiles[name];
				for (const k of ["codex", "qoder"] as AgentName[]) if (cfg.defaults?.[k] === name) delete cfg.defaults[k];
				saveAgentsConfig(cfg);
				return ctx.ui.notify(`已删除 ${name}`, "info");
			}

			if (sub === "add") {
				const [name, agentArg] = rest;
				if (!name)
					return ctx.ui.notify(
						"用法：/agent-profile add <名> <codex|qoder> [--config-dir 目录] [--bin 路径] [--model 模型] [--effort high]",
						"warning",
					);
				const agent: AgentName = agentArg === "qoder" ? "qoder" : "codex";
				profiles[name] = {
					agent,
					bin: flag("bin"),
					configDir: flag("config-dir") ?? flag("config"),
					model: flag("model"),
					effort: flag("effort"),
				};
				cfg.defaults = { ...(cfg.defaults ?? {}), [agent]: cfg.defaults?.[agent] ?? name };
				saveAgentsConfig(cfg);
				return ctx.ui.notify(`已添加 ${name}（${agent}）${cfg.defaults?.[agent] === name ? "，并设为默认" : ""}`, "info");
			}

			ctx.ui.notify("子命令：list | use <名> | add <名> <codex|qoder> | set <名> | rm <名> | detect [--save]", "warning");
		},
	});

	pi.registerCommand("agent-mem", {
		description: "只读内存盘点：可用内存 / swap / 裸 qoder daemon 占用（不杀任何进程）",
		handler: async (_args, ctx) => ctx.ui.notify(describeMemory(), "info"),
	});

	pi.registerCommand("agent-model", {
		description:
			"查看/设置模型与思考强度：/agent-model [codex|qoder|<profile 名>] [<model> [<effort>]] [--clear]（profile 名 = 只改该账户）",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			const [who, ...rest] = raw.split(/\s+/);
			// 没带参数（或只带目标）就弹选择框：记住模型名和 tier 名不该是使用前提
			const wantsPicker = ctx.hasUI && (who === undefined || (rest.length === 0 && who !== "--clear" && !who.startsWith("-")));
			if (wantsPicker) {
				const flow = await runModelFlow(ctx, loadAgentsConfig(), who === undefined ? undefined : who);
				return ctx.ui.notify(flow ? flow.message : "已取消，未改动任何档位。", flow ? flow.level : "info");
			}
			if (!raw || who === "--clear" || who.startsWith("-")) {
				if (who === "--clear") {
					saveAgentModel("codex", { model: "", effort: "" });
					saveAgentModel("qoder", { model: "", effort: "" });
					return ctx.ui.notify("已清空 codex/qoder 的默认档位（回到 CLI 自身配置）", "info");
				}

				const cfg = loadAgentsConfig();
				const profileRows = Object.entries(cfg.profiles ?? {})
					.filter(([, pf]) => pf.agent === "qoder" || pf.agent === "codex")
					.map(([name, pf]) => `  ${name}: ${pf.model ?? "未设"}${pf.effort ? ` / ${pf.effort}` : ""}  ← profile 级`);
				return ctx.ui.notify(
					[
						describeAgentModel("codex"),
						describeAgentModel("qoder"),
						...(profileRows.length ? ["", "profile 级档位（优先级高于 agent 级）：", ...profileRows] : []),
						"",
						"设置：/agent-model <codex|qoder|<profile 名>> <model> [effort]",
						"强度候选由各厂商 CLI 自己提供（见 /agent-model 的选择框）；探测不到时可以手动输入。",
						"codex/qoder 写 agent 级默认；profile 名只改那一个账户（公司机给 qoder-fe/be/agent 分别配模型就用这个）",
						"任务级 delegate({model,effort}) 仍然最优先。",
					].join("\n"),
					"info",
				);
			}
			const target = who;
			const cfg = loadAgentsConfig();
			const profile = cfg.profiles?.[target];
			const isAgentTarget = target === "codex" || target === "qoder";
			if (!profile && !isAgentTarget)
				return ctx.ui.notify(
					`未知目标：${target}。可以是 codex / qoder（agent 级默认），也可以是已注册的 profile 名（现有：${Object.keys(cfg.profiles ?? {}).join("、") || "无"}）`,
					"warning",
				);
			const parts = rest.filter((x) => x !== "--clear");
			const clearing = rest.includes("--clear") || !parts.length;
			const effortRaw = parts[1];
			// 真源是 CLI 自己报的档位；探测不到就不拦（交给 CLI 报错），也不自造候选
			const verdict = effortRaw
				? effortVerdict(profile?.agent ?? target, { bin: profile?.bin, configDir: profile?.configDir }, effortRaw)
				: undefined;
			if (!clearing && effortRaw && verdict && !verdict.ok)
				return ctx.ui.notify(`思考强度 ${effortRaw} 不在该 CLI 的合法集合里（可选：${verdict.allowed.join(" | ")}）`, "warning");

			// profile 级：只改这个实例的 model/effort（优先级高于 agent 级默认）
			if (profile) {
				const profiles = (cfg.profiles ??= {});
				if (clearing) {
					delete profiles[target].model;
					delete profiles[target].effort;
				} else {
					profiles[target].model = parts[0];
					if (effortRaw) profiles[target].effort = effortRaw;
				}
				saveAgentsConfig(cfg);
				const now = profiles[target];
				return ctx.ui.notify(
					`${target}（${now.agent}）档位已${clearing ? "清空" : "保存"}：${now.model ? `model=${now.model}` : "model=未设（回落 agent 级/环境/CLI）"}${now.effort ? ` · effort=${now.effort}` : ""}`,
					"info",
				);
			}

			// agent 级默认（原有行为）
			const agent = target as AgentName;
			if (clearing) {
				saveAgentModel(agent, { model: "", effort: "" });
				return ctx.ui.notify(`${agent} 默认档位已清空\n${describeAgentModel(agent)}`, "info");
			}
			saveAgentModel(agent, { model: parts[0], ...(effortRaw ? { effort: effortRaw } : {}) });
			return ctx.ui.notify(`${agent} 默认档位已保存\n${describeAgentModel(agent)}`, "info");
		},
	});
}

/**
 * `/agent-transport`：查看/设置某个 profile 的传输偏好。
 *
 * 为什么需要这个命令：传输开关如果只能靠进程环境变量（PI_MULTI_AGENT_SDK），
 * 试一次 SDK 就要重启 Pi——等于这个能力在日常里不可用。这里把偏好落到 profile 上，
 * 改完下一次派发即生效（选择器每次派发都会重新读配置）。
 *
 * 取值说明：
 *   sdk    = 走该 agent 的 SDK（codex-sdk / qoder-agent-sdk），不可用则回退 exec
 *   exec   = 强制命令行路径
 *   auto   = 不写偏好（沿用环境变量与默认规则）
 */
export function registerTransportCommand(pi: ExtensionAPI): void {
	pi.registerCommand("agent-transport", {
		description: "查看/设置 profile 传输：/agent-transport [profile] [sdk|app-server|exec|auto] [--dry-run]",
		handler: async (args, ctx) => {
			const tokens = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const dryRun = tokens.includes("--dry-run");
			const rest = tokens.filter((t) => t !== "--dry-run");
			const [profileArg, mode] = rest;
			const config = loadAgentsConfig();
			const profiles = Object.entries(config.profiles ?? {});
			if (!profiles.length) return ctx.ui.notify("agents.json 里还没有 profile，先跑 /agent-setup 或手写一个。", "warning");

			// 只带一个参数且它像模式时，视为"未指定 profile：作用于唯一/默认 profile"。
			const MODES = ["sdk", "app-server", "exec", "auto"];
			const target = profileArg && !MODES.includes(profileArg) ? profileArg : undefined;
			const action = target ? mode : profileArg;
			const envFlag = process.env.PI_MULTI_AGENT_SDK === "1" ? "sdk" : process.env.PI_MULTI_AGENT_SDK === "0" ? "exec" : "auto";
			const render = (name: string, value: string | undefined) =>
				`${name}: transport=${value ?? "auto"}（环境变量 ${envFlag}${value ? `，profile 优先` : ""}）`;

			if (!action) {
				return ctx.ui.notify(profiles.map(([name, p]) => render(name, (p as { transport?: string }).transport)).join("\n"), "info");
			}
			if (!MODES.includes(action)) {
				return ctx.ui.notify(
					`用法：/agent-transport [profile] sdk|app-server|exec|auto [--dry-run]\n已知 profile：${profiles.map(([n]) => n).join(", ")}`,
					"warning",
				);
			}
			const name = target ?? String(profiles[0][0]);
			const current = (config.profiles as Record<string, { transport?: string }>)[name];
			if (!current) return ctx.ui.notify(`没有 profile ${name}；已知：${profiles.map(([n]) => n).join(", ")}`, "warning");
			if (dryRun) return ctx.ui.notify(`${name}: ${current.transport ?? "auto"} → ${action}（dry-run，未写入）`, "info");
			if (action === "auto") delete current.transport;
			else current.transport = action;
			saveAgentsConfig(config as never);
			ctx.ui.notify(`${name}: transport 已设为 ${action}（下一次派发生效）`, "info");
		},
	});
}

/**
 * 回收孤儿 qoder daemon：Pi 被强杀时 SDK daemon 没人收尾，会以 ppid=1 挂几天占内存。
 * 默认只报清单（含判定依据）；`--yes` 才真回收，走同一套判据。
 * 为什么默认不杀：这台机器上有些 qoderclicn 是别的 bot 起的，只有登记过的才敢确认主人已死。
 */
function registerCleanupCommand(pi: ExtensionAPI) {
	pi.registerCommand("agent-cleanup", {
		description: "回收孤儿 qoder daemon（默认只报告，加 --yes 才杀）",
		handler: async (args, ctx) => {
			const yes = (args ?? "").includes("--yes");
			const orphans = findOrphanDaemons();
			if (!orphans.length) return ctx.ui.notify("没有超过 1 小时的孤儿 qoder daemon（登记与 ppid=1 两档都没命中）。", "info");
			const totalMb = orphans.reduce((sum, o) => sum + o.rssMb, 0);
			const lines = orphans.map(
				(o) =>
					`  pid=${o.pid}  ${o.rssMb}MB  已运行 ${Math.round(o.elapsedSec / 60)}min  [${o.autoReapable ? "登记确认" : "仅启发式"}] ${o.reason}`,
			);
			if (!yes) {
				return ctx.ui.notify(
					[
						`孤儿 qoder daemon ${orphans.length} 个，回收可释放约 ${totalMb}MB：`,
						...lines,
						"确认回收：/agent-cleanup --yes",
					].join("\n"),
					"warning",
				);
			}
			const result = await reapOrphanDaemonsConfirming(false);
			ctx.ui.notify(
				`已回收 ${result.killed} 个孤儿 daemon，释放约 ${result.freedMb}MB` +
					`${result.forced ? `（其中 ${result.forced} 个 SIGTERM 没走、已 SIGKILL）` : ""}` +
					`${result.skipped ? `（${result.skipped} 个没杀成）` : ""}`,
				"info",
			);
		},
	});
}

/** 会话级并发上限：这个 Pi 会话最多同时调用几个外部 agent（与账户额度、跨进程锁无关）。 */
function registerParallelCommand(pi: ExtensionAPI, state: ExtensionState) {
	pi.registerCommand("agent-parallel", {
		description: "查看/设置本会话并发上限：/agent-parallel [n]（默认 4，范围 1-16）",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim();
			if (!raw) {
				const snap = state.scheduler?.snapshot?.();
				const running = snap ? snap.active : state.jobs.size;
				return ctx.ui.notify(
					`并发上限 ${getMaxParallel()}（当前运行 ${running}${snap ? ` / 排队 ${snap.queued}` : ""}）\n` +
						"这是**本会话**的并发数，不是账户额度；跨进程仓库锁是另一件事（默认关）。",
					"info",
				);
			}
			const n = Number(raw);
			if (!Number.isFinite(n) || n < 1) return ctx.ui.notify("用法：/agent-parallel <1-16>", "warning");
			const applied = setMaxParallel(n);
			state.scheduler?.setMaxParallel?.(applied);
			ctx.ui.notify(`并发上限已改为 ${applied}（本会话生效，重启回到默认）`, "info");
		},
	});
}
