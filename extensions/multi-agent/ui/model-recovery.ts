/**
 * 把"模型不在账号可用清单里"的失败记进本机台账（下次派发就能提前避开）。
 *
 * 为什么单独成模块：这段是**错误文本 → 本机台账**的翻译，与 delegate 的参数校验/回执渲染无关；
 * 留在 `ui/tools.ts` 里既挤破 450 行上限，也让"模型不可用"这条链路难以单测。
 * 边界：只读结果、只写台账（`markModelUnavailable`），不改派发结果。
 */
import { markModelUnavailable } from "../core/model-catalog.js";
import { pickProfile } from "../core/agents-config.js";
import type { RunResult } from "../core/types.js";

export function rememberRejectedModels(results: RunResult[]): void {
	for (const result of results) {
		const text = `${result.lastMessage ?? ""} ${(result.messages ?? []).join(" ") ?? ""}`;
		if (!/model_not_in_accessible_catalog|Model metadata for .* not found/i.test(text)) continue;
		// 模型名只能从错误文本里取（RunResult 不记录请求的模型）；取不到就不写，别瞎记
		const model =
			text.match(/['"`]([\w.-]+)['"`] model is not supported/i)?.[1] ?? text.match(/model metadata for `?([\w.-]+)`?/i)?.[1];
		if (!model) continue;
		const agent = result.agent === "qoder" ? "qoder" : "codex";
		const picked = pickProfile(agent);
		markModelUnavailable(agent, picked.profile.configDir, model, text.slice(0, 160));
	}
}
