/**
 * status-bar — 底部状态栏的唯一写者。
 *
 * 产品决策：footer 是「扫一眼就要看懂」的地方，所以只保留四个信息，按「需要动作 → 正在花钱 → 花了多少」排序：
 *
 *   待办2 · 后台1 · 本轮4.7cr · 会话33cr
 *
 * 规则：
 *  - 值为 0/未知的段**整段不出现**，不占位置也不显示 0（footer 一长就没人看）
 *  - unit 由 provider 决定（百炼 cr、火山 次），不硬编码
 *  - 数字压缩：≥1000 用 k 表示，保留一位小数；<10 保留一位小数，其余取整
 *  - 超过阈值才加 ⚠，且不重复写文案——细节留给 /cost、/cost-agents 这些命令
 *  - 金额（¥）不进 footer：footer 只显示计费单位，换算成钱放命令里，避免两套数字打架
 *
 * 为什么集中成一个 key：以前 plan-quota / plan-batch / plan-review 各写一个 key，
 * footer 变成三段互相重复的长句（会话 33.3 Credits … 本轮 11 次 ≈ 4.7 Credits … 待复盘 1 项）。
 * 现在只有一个 `plan` key，由这里统一拼装。
 */

export interface BarFields {
	/** 需要你处理的事（复盘检查点、待答问题等） */
	todo?: number;
	/** 本目录正在跑的后台任务 */
	jobs?: number;
	/** 其他目录正在跑的后台任务（只报数字，不点名） */
	jobsOther?: number;
	/** 本轮（一次用户请求）累计消耗 */
	turn?: number;
	/** 本会话累计消耗 */
	session?: number;
	/** 计费单位：cr / 次 */
	unit?: string;
	/** 本轮超出预警阈值 */
	turnWarn?: boolean;
}

const state: BarFields = {};

export function compact(n: number): string {
	if (!Number.isFinite(n)) return "?";
	if (n >= 10_000) return `${(n / 1000).toFixed(0)}k`;
	if (n >= 1_000) return `${(n / 1000).toFixed(1)}k`;
	if (n >= 10) return `${Math.round(n)}`;
	return `${n.toFixed(1)}`;
}

export function renderBar(f: BarFields): string | undefined {
	const unit = f.unit ?? "";
	const parts: string[] = [];
	if (f.todo && f.todo > 0) parts.push(`待办${f.todo}`);
	if (f.jobs && f.jobs > 0) parts.push(`后台任务${f.jobs}个`);
	if (f.jobsOther && f.jobsOther > 0) parts.push(`其它目录后台${f.jobsOther}个`);
	if (f.turn !== undefined && f.turn > 0) parts.push(`本轮${f.turnWarn ? "⚠" : ""}${compact(f.turn)}${unit}`);
	if (f.session !== undefined && f.session > 0) parts.push(`会话${compact(f.session)}${unit}`);
	return parts.length ? parts.join(" · ") : undefined;
}

/** 合并式更新：任何扩展只改自己的字段，其余保持不变。 */
export function patchBar(ctx: { ui?: { setStatus?: (key: string, text?: string) => void } }, patch: Partial<BarFields>): void {
	for (const [k, v] of Object.entries(patch)) {
		if (v === undefined) delete (state as Record<string, unknown>)[k];
		else (state as Record<string, unknown>)[k] = v;
	}
	try {
		ctx?.ui?.setStatus?.("plan", renderBar(state));
	} catch {
		/* footer 渲染失败不能影响主流程 */
	}
}

export function resetBar(ctx?: { ui?: { setStatus?: (key: string, text?: string) => void } }): void {
	for (const k of Object.keys(state)) delete (state as Record<string, unknown>)[k];
	try {
		ctx?.ui?.setStatus?.("plan", undefined);
	} catch {
		/* ignore */
	}
}

/** 测试用：只读快照 */
export function barSnapshot(): BarFields {
	return { ...state };
}
