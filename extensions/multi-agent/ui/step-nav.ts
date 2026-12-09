/**
 * 分步交互的"上一步"约定：只靠 Esc 退出等于每一步都是末路——用户选错了目标账户，
 * 只能整条重来。这里把两种动作分开：
 *   Esc（或选「← 返回上一步」） → 回到上一步；
 *   第一步再退回              → 取消整个流程（不写盘）。
 *
 * 为什么 Esc 也算"后退"：终端里 Esc 是"离开当前这层"的肌肉记忆，
 * 而取消整体已经由"第一步再退"兜住，用户不会卡死在里面。
 */
export const BACK_LABEL = "← 返回上一步";

export type Step<T> = { kind: "value"; value: T } | { kind: "back" };

type NavCtx = {
	ui: {
		select(title: string, options: string[]): Promise<string | undefined>;
		input(title: string, placeholder?: string): Promise<string | undefined>;
	};
};

export async function selectStep(ctx: NavCtx, title: string, options: string[]): Promise<Step<string>> {
	const picked = await ctx.ui.select(title, [...options, BACK_LABEL]);
	if (picked === undefined || picked === BACK_LABEL) return { kind: "back" };
	return { kind: "value", value: picked };
}

/** 输入框没有"返回"按钮：空提交（Esc）同样视为后退 */
export async function inputStep(ctx: NavCtx, title: string, placeholder?: string): Promise<Step<string>> {
	const typed = (await ctx.ui.input(title, placeholder))?.trim();
	if (!typed) return { kind: "back" };
	return { kind: "value", value: typed };
}

/** 子流程把控制权交回主菜单（而不是结束整个会话交互） */
export const BACK_TO_MENU: unique symbol = Symbol("back-to-menu");
