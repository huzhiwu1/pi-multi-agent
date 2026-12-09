/**
 * 读 qoder 自己声明的上下文窗口：`<configDir>/settings.json` 的
 * `model.name`（当前模型别名）+ `model.preferences["qoder/<别名>"].contextWindow`。
 *
 * 为什么要读它：实测（2026-12-09）我们在 headless 里用 `-m <模型名>` 派发时，
 * qoder 运行日志是 `model=dmodel reasoning_effort=none context_window=none`——
 * **settings.json 里的 contextWindow 不会自动带到我们这条路径上**，
 * 而交互会话里同样的账户是 `context_window=1000000`。所以要把账户已经声明的值读出来，
 * 在选择框里作为默认推荐（而不是我们自己猜一个数字）。
 *
 * 局限：preferences 的键是**内部别名**（dfmodel / qfmodel …），而 `--list-models` 给的是展示名
 * （DeepSeek-V4-Pro …），两者没有公开映射。因此这里只按"账户当前声明的模型"给出建议值，
 * 不试图把每个展示名都映射到窗口。
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface QoderSettings {
	/** settings.json 里 model.name（内部别名），未设置则 undefined */
	alias?: string;
	/** 别名 → contextWindow（只保留有值的） */
	contexts: Record<string, number>;
}

export function expandQoderConfigDir(configDir?: string): string {
	const dir = configDir ?? join(homedir(), ".qoder-cn");
	return dir.replace(/^~(?=\/|$)/, homedir());
}

export function readQoderSettings(configDir?: string): QoderSettings {
	try {
		const raw = JSON.parse(readFileSync(join(expandQoderConfigDir(configDir), "settings.json"), "utf8")) as {
			model?: { name?: string; preferences?: Record<string, { contextWindow?: number }> };
		};
		const preferences = raw.model?.preferences ?? {};
		const contexts: Record<string, number> = {};
		for (const [key, value] of Object.entries(preferences)) {
			// 键形如 "qoder/dfmodel"：去掉阶段前缀，只留别名
			const alias = key.includes("/") ? key.split("/").pop()! : key;
			if (typeof value?.contextWindow === "number" && value.contextWindow > 0) contexts[alias] = value.contextWindow;
		}
		return { alias: raw.model?.name, contexts };
	} catch {
		return { contexts: {} };
	}
}

/** 该账户当前为"它自己声明的模型"设的窗口；没有就当未声明（返回 undefined） */
export function declaredContextWindow(configDir?: string): number | undefined {
	const settings = readQoderSettings(configDir);
	if (settings.alias && settings.contexts[settings.alias]) return settings.contexts[settings.alias];
	// 只声明了一个模型时就用它：绝大多数账户是单模型
	const values = Object.values(settings.contexts);
	return values.length === 1 ? values[0] : undefined;
}
