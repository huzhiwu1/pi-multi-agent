/**
 * 每轮注入的「外部 agent 能力事实」：可用模型、思考强度取值、能否插话、本机账户。
 *
 * 为什么需要（用户要求）：把"用哪个 agent / 哪个模型 / 什么强度"交给主 agent 自主判断，
 * 而不是我们写死一份 agent 定义。前提就是**事实必须每轮可见**——模型不知道有哪些模型，
 * 就只会在默认档上打转（实测：配额吃紧时仍一直用最贵的那个）。
 *
 * 边界（与 AGENTS.md「提示词只陈述事实」一致）：
 * - 只列字段与取值，**不写推荐**、不写"哪个更好"；
 * - 数据来自 CLI 自己（`--list-models` / 强度报错文案），探测失败就写"未知"，绝不编造；
 * - 全部走 `catalogFor` 的缓存，命中时不付进程启动成本。
 */
import { loadAgentsConfig } from "../core/agents-config.js";
import { cachedCatalog, catalogKey } from "../core/model-catalog.js";
import type { AgentsConfig } from "../core/types.js";

/** 传输是否能插话（决定主 agent 能不能"边跑边改方向"）。 */
const STEERABLE: Record<string, string> = {
	qoder: "可插话（daemon 常驻，支持 codex_steer）",
	codex: "可插话（app-server 常驻，支持 codex_steer）",
};

/** 只读缓存，不探测：提示词是**每轮**构建的，起子进程（qoder 实测 ~4s）会把回合拖慢。 */
function qoderCatalog(): { models: string[]; efforts: string[] } {
	return cachedCatalog(catalogKey("qoder"));
}

function codexCatalog(): { models: string[]; efforts: string[] } {
	const cached = cachedCatalog(catalogKey("codex"));
	// codex 没有 `--list-models`；缓存空时用 CLI 校验文案里的已知强度取值兜底（模型名仍写未知）。
	return { models: cached.models, efforts: cached.efforts.length ? cached.efforts : ["minimal", "low", "medium", "high", "ultra"] };
}

export function renderCapabilityFacts(cfg: AgentsConfig = loadAgentsConfig()): string[] {
	const lines: string[] = ["## 外部 agent 的能力事实（选哪个由你判断；这一节只列事实，不含推荐）"];
	const profiles = Object.entries(cfg.profiles ?? {});
	for (const agent of ["qoder", "codex"] as const) {
		const mine = profiles.filter(([, profile]) => profile.agent === agent);
		if (!mine.length) continue;
		const catalog = agent === "qoder" ? qoderCatalog() : codexCatalog();
		const models = catalog.models.length ? catalog.models.join(" / ") : "未知（`/agent model` 打开一次选择框即可探测并缓存）";
		const efforts = catalog.efforts.length ? catalog.efforts.join(" | ") : "未知";
		lines.push(`- **${agent}**：${STEERABLE[agent] ?? "一次性进程（exec，不能插话）"}`);
		lines.push(`  · 可用模型：${models}`);
		lines.push(`  · 思考强度：${efforts}`);
		const accounts = mine.map(([name, profile]) => {
			const parts = [
				profile.model ?? "未设（沿用 CLI 默认）",
				profile.effort ? `effort=${profile.effort}` : "",
				profile.contextWindow ? `ctx=${profile.contextWindow}` : "",
			];
			return `${name}（${parts.filter(Boolean).join(", ")}）`;
		});
		lines.push(`  · 本机账户：${accounts.join("、")}`);
	}
	lines.push("- 额度/能力变化时优先换账户或换 agent（`codex_job` / `/agent quota` 可查），不要在同一账户上连试。");
	return lines;
}
