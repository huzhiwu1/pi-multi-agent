/**
 * 页脚/列表里的问题预览：把提问压成一行（像思考块那样能看见"在问什么"）。
 *
 * 这个文件原先是「外部 agent 的问题该由谁回答」的分类器（`classifyQuestionOwner`）：
 * 用正则把"取舍/凭据/删数据"划给**人**。2026-12-13 用户裁决把这套去掉了——
 * 外部 agent 的问题**一律由 Pi 回答**：Pi 有仓库和上下文，人没有；
 * 真正需要人拍板的，由 **Pi 自己用 `ask_user`** 重新表述后去问（带背景 + 选项），
 * 而不是把 agent 的原话原样甩给人（实测：人被问到"编排状态真相层用哪种"，他上下文不足，答不了）。
 */
export function previewQuestion(text: string | undefined, limit = 80): string {
	const line = (text ?? "").replace(/\s+/g, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}
