/**
 * 判断一条"外部 agent 的提问"该由谁回答：**Pi 自己**，还是**人**。
 *
 * 现场（2026-12-10 用户反馈）：一条只读核对类提问（"请 Pi 代为执行 git show 7768dc4 …"）
 * 被当成"待人工回答"推到页脚，人得点进去、再转述给 Pi。这类问题 Pi 一条命令就能答，
 * 却让用户当传话筒——这是流程设计错，不是用户该忍的成本。
 *
 * 判据：**只有真正需要人拍板的**才归人（产品取舍 / 外部凭据 / 删数据 / 跨仓权限 / 付款发布）。
 * 其余一律归 Pi（查仓库、跑只读命令、核对证据、解释实现）。判不准时归 Pi —— 让能力更强的一方先试，
 * 人只在"Pi 明确说答不了"时接手（`ask_user` 是那条出口）。
 */
export type QuestionOwner = "pi" | "user";

const USER_PATTERNS: RegExp[] = [
	/要不要|是否要|选哪个|二选一|取舍|倾向|你希望|你倾向/,
	/产品(决定|策略|取舍)|业务决定|拍板/,
	/凭据|密码|token|api[ _-]?key|账号|登录|授权/,
	/删除|清空|回滚|下线|发布|部署到生产|付款|支付|打款/,
	/跨(仓库|团队)|权限申请|who should|which option/i,
];

export function classifyQuestionOwner(text: string | undefined): QuestionOwner {
	const value = (text ?? "").trim();
	if (!value) return "pi";
	// 反向优先：明确写着"需要 Pi 执行/核对/查阅"的，即使带疑问词也归 Pi。
	if (/请\s*Pi|由\s*Pi|Pi\s*(代为|来|侧)|需要\s*Pi\s*(确认|执行|核对|查)/i.test(value)) return "pi";
	return USER_PATTERNS.some((pattern) => pattern.test(value)) ? "user" : "pi";
}

/** 页脚预览：把提问压成一行（像思考块那样能看见"在问什么"）。 */
export function previewQuestion(text: string | undefined, limit = 80): string {
	const line = (text ?? "").replace(/\s+/g, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
