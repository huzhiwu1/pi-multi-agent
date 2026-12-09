/**
 * 派发边界的模型/档位校验：现在选项由厂商 CLI 提供（见 core/model-catalog.ts），
 * 于是"用户/模型传了一个该账户不支持的值"必须在**派发之前**说清楚——
 * 否则要等一次真实运行失败，既费额度又难定位（尤其 app-server / SDK 走协议枚举，报错很含糊）。
 *
 * 边界取舍：
 *  - 只在**边界**（delegate 参数）做一次，内部不再重复校验；
 *  - 只在探测到清单（非空）时才判：缓存可能过时，宁可不判也不误拦；
 *  - `force:true` 是逃生口（与 sandbox=full 的既有约定一致）。
 */
import type { ModelCatalog } from "./model-catalog.js";

export function modelCatalogRefusal(input: {
	profileName: string;
	model?: string;
	effort?: string;
	catalog: ModelCatalog;
	force?: boolean;
}): string | undefined {
	if (input.force) return undefined;
	const { profileName, model, effort, catalog } = input;
	if (effort && catalog.efforts.length && !catalog.efforts.includes(effort)) {
		return `思考强度 ${effort} 不在 ${profileName} 这账户的合法集合里（CLI 报的是：${catalog.efforts.join(" | ")}）。改成合法值：/agent model ${profileName} --effort <${catalog.efforts.slice(0, 4).join("|")}>；或传 force:true 跳过校验。`;
	}
	if (model && catalog.models.length && !catalog.models.includes(model)) {
		return `模型 ${model} 不在 ${profileName} 这账户的清单里（CLI 报的是：${catalog.models.slice(0, 8).join(" | ")}${catalog.models.length > 8 ? " …" : ""}）。选一个该账户能用的：/agent model ${profileName} <模型> --effort <强度>（/agent model 不带参数可看当前账户的候选列表）。多账户各自可见的模型不同；清单按 CLI 版本缓存，换套餐后可删 ~/.pi/agent/model-catalog.json 重探。`;
	}
	return undefined;
}

/**
 * "这个模型用不了"时给用户的**一步动作**：我们不做自动换模型（判定复杂度会扩散到派发链），
 * 但必须把可执行指令交到手上——否则用户只知道失败，不知道该敲什么。
 */
export function withModelFixHint(error: string | undefined, profileName: string, model?: string): string | undefined {
	// 只认"模型层面被拒"的报错：编译/test 挂掉不该混进模型建议
	if (!error || !/model_not_in_accessible_catalog|model_not_found/i.test(error)) return error;
	const hint = modelFixHint(profileName, model);
	return `${error}\n${hint}`;
}

export function modelFixHint(profileName: string, model?: string): string {
	return `该账户用不了 ${model ?? "这个模型"}：用 /agent model ${profileName} 看候选，再 /agent model ${profileName} <模型> --effort <强度> 固定下来`;
}

/**
 * 慢得不对劲时给**一句**建议，不自动改任何配置。
 *
 * 判据刻意保守：只读任务 + 单次超过 3 分钟。历史对比（"同款任务别人 11s"）需要聚合统计，
 * 收益小、复杂度高，这里不做——用户真正的诉求是"我怀疑模型不行时知道敲什么"。
 */
export function slowModelHint(
	results: { sandbox?: string; durationMs?: number; profile?: string }[],
	thresholdMs = 180_000,
): string | undefined {
	const slow = results.find((result) => (result.durationMs ?? 0) > thresholdMs && (result.sandbox ?? "").includes("read"));
	if (!slow) return undefined;
	const profile = slow.profile ?? "<账户名>";
	const seconds = Math.round((slow.durationMs ?? 0) / 1000);
	return `提示：这次只读任务用了 ${seconds}s，偏慢。若怀疑模型/强度选重了，可以：/agent model ${profile} 看候选，再 /agent model ${profile} <模型> --effort <强度> 固定下来（不会自动帮你改）。`;
}
