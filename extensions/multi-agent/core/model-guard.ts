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
		return `思考强度 ${effort} 不在 ${profileName} 这账户的合法集合里（CLI 报的是：${catalog.efforts.join(" | ")}）。改这里，或传 force:true 跳过校验。`;
	}
	if (model && catalog.models.length && !catalog.models.includes(model)) {
		return `模型 ${model} 不在 ${profileName} 这账户的清单里（CLI 报的是：${catalog.models.join(" | ")}）。多账户各自可见的模型不同；清单是按 CLI 版本缓存的，换套餐后可清空 ~/.pi/agent/model-catalog.json 再试，或传 force:true 跳过校验。`;
	}
	return undefined;
}
