/**
 * 「浏览器/平台验收型任务」的判据与契约片段。
 *
 * 现场（ISSUES 2026-12-11，同一类六个 issue I-047~I-052）：外派"去页面上验证一下"时反复出现——
 * 只读沙箱下 agent 不敢点按钮（验收退化成"看渲染"）、登录态过期无从自救、平台防重拦截后只剩旁白、
 * 结论没有落盘。根因不是模型不会做，而是**这类任务的契约没写进 brief**：允许点到什么程度、
 * 失败时交什么证据、登录态怎么先探。
 *
 * 边界：只做关键词判定与文案生成，不改沙箱、不替调用方做决定（要不要交互是人的选择）。
 */
const BROWSER_HINTS = [
	/浏览器|页面|按钮|点击|表单|截图|控制台|console/i,
	/chrome|devtools|puppeteer|playwright/i,
	/E2E|端到端|验收页面|登录态|扫码登录/i,
	/点击后|刷新后|跳转|弹窗|下拉/i,
];

export function looksLikeBrowserTask(task: string | undefined, acceptance: string[] | undefined): boolean {
	const text = [task ?? "", ...(acceptance ?? [])].join("\n");
	return BROWSER_HINTS.some((pattern) => pattern.test(text));
}

/** brief §3 追加的契约行（只在判定为浏览器任务时给）。 */
export function browserTaskContract(): string[] {
	return [
		"- 这是**浏览器/页面型任务**：先调 `evaluate_script` 看当前 URL 与标题，确认**没有跳到登录页**；跳了就停下，",
		"  把「需要登录 + 目标 URL」写进 `blocker`（登录态只有人能补，别自己猜账号）。",
		"- 允许交互但要写明边界：只做**可逆**操作（打开页面、读文本、点开面板、截图）；",
		"  **不要提交表单、不要删除/发布数据**，除非任务明确要求。每条验收都给出「点了什么 → 页面变成什么」的原文证据。",
		"- 平台有防重复调用/限流：同一个操作被拦时**不要连点**，改等 2~5 秒再试一次；仍失败就把拦截提示原文写进 `blocker`。",
		"- 报告里的「验证」段必须落盘可复现的东西：目标 URL、关键选择器或元素文本、控制台报错原文、截图路径（若有）。",
		"  **证据文件（截图/导出）存到本次 run 目录下**（`<runDir>/evidence/`），不要只写 /tmp：`/tmp` 会被清理，",
		"  而 run 目录随回执长期保留——实测一张验收截图写到 /tmp，隔天复核时已经不存在了。",
		"  **不要复述 brief 的指令或工具提示**（那是给你的，不是结论）。",
	];
}

/**
 * 没指定角色时，浏览器验收任务自动用 `qa-browser`。
 *
 * 为什么自动而不是让人每次填：外部 agent **看不到主 agent 的对话历史**，也不具备"自己补齐上下文"的能力
 * （用户指出：这不是契约问题，是上下文不足）。角色是它唯一能拿到"我是谁、边界在哪、交什么证据"的来源，
 * 漏了就必然退化成"看渲染就说正常"。
 *
 * 边界：显式 `role` 永远优先（不做覆盖）；只读沙箱下不自动切角色——那种任务本来就点不了东西，
 * 由 preflight 警告提示人改沙箱，而不是偷偷换个角色让它硬着头皮做。
 */
export function autoRoleForTask(options: { task?: string; acceptance?: string[]; role?: string; sandbox?: string }): string | undefined {
	if (options.role) return undefined;
	if (options.sandbox === "read") return undefined;
	return looksLikeBrowserTask(options.task, options.acceptance) ? "qa-browser" : undefined;
}
