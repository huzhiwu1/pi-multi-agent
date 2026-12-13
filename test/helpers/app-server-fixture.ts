/**
 * 测试 fixture 的协议桥：保留各场景已有 exec JSONL 生成器，同时让编排真正经过 app-server 选路。
 * 仅编译进测试，不被生产扩展导入；真实 app-server 的握手、thread/resume 与事件解析仍全部执行。
 */
export const APP_SERVER_FIXTURE_PRELUDE = String.raw`
if (process.argv.includes("app-server")) {
	if (process.argv.includes("--help")) process.exit(0);
	let inactivityWatchdog;
	const armInactivityWatchdog = () => {
		if (inactivityWatchdog) clearTimeout(inactivityWatchdog);
		inactivityWatchdog = setTimeout(() => {
			console.error("app-server fixture received no request for 30s");
			process.exit(1);
		}, 30000);
		inactivityWatchdog.unref();
	};
	armInactivityWatchdog();
	const readline = require("node:readline");
	const fs = require("node:fs");
	const os = require("node:os");
	const path = require("node:path");
	const { spawnSync } = require("node:child_process");
	let threadId = "11111111-1111-4111-8111-111111111111";
	let cwd = process.cwd();
	let sandbox = "read-only";
	let resumed = false;
	let turnNumber = 0;
	let exitTimer;
	const write = (message) => console.log(JSON.stringify(message));
	readline.createInterface({ input: process.stdin }).on("line", (line) => {
		armInactivityWatchdog();
		if (exitTimer) clearTimeout(exitTimer);
		const { id, method, params } = JSON.parse(line);
		const reply = (result) => write({ id, result });
		if (method === "initialize") return reply({});
		if (method === "initialized") return;
		if (["thread/start", "thread/resume", "thread/fork"].includes(method)) {
			resumed = method !== "thread/start";
			cwd = params.cwd;
			sandbox = params.sandbox;
			if (params.threadId) threadId = params.threadId;
			else if (process.env.APP_SERVER_FIXTURE_THREAD_PER_CWD === "1") {
				// 并行场景需要证明 lease 按 thread 隔离；同一 cwd 续跑仍得到稳定 id。
				const digest = require("node:crypto").createHash("sha256").update(cwd).digest("hex").slice(0, 32);
				threadId = [digest.slice(0, 8), digest.slice(8, 12), "4" + digest.slice(13, 16), "8" + digest.slice(17, 20), digest.slice(20)].join("-");
			}
			return reply({ thread: { id: threadId } });
		}
		if (method === "thread/unsubscribe") return reply({});
		if (method !== "turn/start") return reply({});
		const turnId = "fixture-turn-" + ++turnNumber;
		const prompt = (params.input ?? []).map((entry) => entry.text ?? "").join("\n");
		if (prompt.includes("fixture:hang-before-completion")) {
			// 已出工具事件但不结束 turn：让真实 attempt-watch 到上限并发起 interrupt。
			write({ method: "item/completed", params: { threadId, turnId, item: { id: "fixture-hang-" + turnNumber, type: "commandExecution", status: "completed", command: "wait for upstream ceiling" } } });
			reply({ turn: { id: turnId } });
			return;
		}
		const taskMatch = prompt.match(/read (a|b|c|d|x)/);
		const outputDir = fs.mkdtempSync(path.join(os.tmpdir(), taskMatch ? "fixture-" + taskMatch[1] + "-" : "app-server-fixture-"));
		fs.writeFileSync(path.join(outputDir, "briefing.md"), prompt);
		const output = path.join(outputDir, "last.md");
		const args = ["exec", "-C", cwd, "-s", sandbox, "-o", output];
		if (resumed) args.push("resume", threadId);
		if (params.outputSchema) {
			const schema = path.join(outputDir, "result.schema.json");
			fs.writeFileSync(schema, JSON.stringify(params.outputSchema));
			args.push("--output-schema", schema);
		}
		args.push("-");
		const executed = spawnSync(process.execPath, [process.argv[1], ...args], {
			cwd,
			env: process.env,
			input: prompt,
			encoding: "utf8",
			timeout: 10000,
		});
		let finished = false;
		let emittedMessage = false;
		for (const outputLine of (executed.stdout ?? "").split("\n").filter(Boolean)) {
			let event;
			try { event = JSON.parse(outputLine); } catch { continue; }
			const item = event.item ?? {};
			if (event.type === "fixture.approval") {
				// 由 exec 场景生成器显式触发，避免改变其它无审批用例的既有输入。
				write({ id: "fixture-approval-" + turnNumber, method: "item/commandExecution/requestApproval", params: { command: event.command } });
			}
			if (event.type === "item.completed" && ["agent_message", "message"].includes(item.type)) {
				const text = item.text ?? (item.content ?? []).map((part) => part.text ?? "").join("");
				emittedMessage = true;
				write({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text } } });
			}
			if (["item.started", "item.completed"].includes(event.type) && ["command_execution", "web_search"].includes(item.type)) {
				write({ method: "item/completed", params: { threadId, turnId, item: { id: item.id ?? "fixture-tool-" + turnNumber, type: item.type === "web_search" ? "webSearch" : "commandExecution", status: "completed", command: item.command ?? item.type } } });
			}
			if (event.type === "turn.completed") {
				finished = true;
				// 真 codex 在收尾时既写 -o 文件、也会给出最终消息。旧夹具只在假 CLI 主动打印
				// agent_message 时才转发，于是"只写报告文件"的夹具拿到空 lastMessage，
				// 报告验证一开（现在恒开）就被判 invalid-json。这里补上这一步。
				if (!emittedMessage) {
					try {
						const text = fs.readFileSync(output, "utf8").trim();
						if (text) {
							emittedMessage = true;
							write({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", text } } });
						}
					} catch {
						// 没有输出文件就不补：让验证按"缺最终答复"报错，而不是伪造内容
					}
				}
				const usage = event.usage ?? {};
				write({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { last: {
					inputTokens: usage.input_tokens ?? 0, cachedInputTokens: usage.cached_input_tokens ?? 0,
					outputTokens: usage.output_tokens ?? 0, reasoningOutputTokens: usage.reasoning_output_tokens ?? 0,
				} } } });
				write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: executed.status === 0 ? "completed" : "failed", error: { message: executed.stderr ?? "fixture exited" } } } });
			}
			if (event.type === "turn.failed") {
				finished = true;
				write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: "failed", error: event.error ?? { message: "fixture failed" } } } });
			}
		}
		if (!finished) write({ method: "turn/completed", params: { threadId, turn: { id: turnId, status: executed.status === 0 ? "completed" : "failed", error: { message: executed.stderr ?? "fixture exited" } } } });
		reply({ turn: { id: turnId } });
		// 等消费方处理完通知再退出；后续 resume 会取消计时，兼顾报告修复与测试进程退出。
		exitTimer = setTimeout(() => process.exit(0), 5000);
		exitTimer.unref();
	});
} else {
`;
