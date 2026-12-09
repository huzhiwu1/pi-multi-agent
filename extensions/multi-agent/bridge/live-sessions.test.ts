import assert from "node:assert/strict";
import { test } from "node:test";
import { runAppServerTurn, steerTurn } from "./app-server.js";
import { createLiveSessions } from "./live-sessions.js";
import { runTaskSession } from "../run/session-loop.js";
import { createSteeringQueue } from "../run/session.js";
import { buildReceipt } from "../store/receipt.js";
import { skipResult } from "../run/report.js";

function checkpoint() {
	let reach!: () => void;
	const promise = new Promise<void>((resolve) => (reach = resolve));
	return { promise, reach };
}

const run = { runId: "steer-run", name: "steer run", runDir: "/nonexistent/steer-run" };
const completed = { ...skipResult(run.name, ""), status: "completed" as const, threadId: "thread" };

test("live app-server steering waits for acknowledgement and records the active turn", async () => {
	const liveSessions = createLiveSessions();
	const acknowledge = checkpoint();
	const sent = checkpoint();
	let route: Parameters<Parameters<typeof runAppServerTurn>[0]["subscribe"]>[0] | undefined;
	const connection = {
		subscribe(notification) {
			route = notification;
		},
		async request(method, params) {
			switch (method) {
				case "thread/start":
					return { thread: { id: "thread" } };
				case "turn/start":
					return { turn: { id: "live-turn" } };
				case "turn/steer":
					assert.deepEqual(params, {
						threadId: "thread",
						expectedTurnId: "live-turn",
						input: [{ type: "text", text: "追加指示", text_elements: [] }],
					});
					sent.reach();
					await acknowledge.promise;
					return { turnId: "live-turn" };
				default:
					assert.fail(method);
			}
		},
		trackTurn() {},
		close() {},
	} satisfies Omit<Parameters<typeof runAppServerTurn>[0], "terminated">;
	const attached = checkpoint();
	const outcome = runTaskSession(undefined, {
		run,
		liveSessions,
		attempt: async ({ liveSession }) => {
			assert.ok(liveSession);
			const events = runAppServerTurn(
				{ ...connection, terminated: Promise.resolve() },
				{
					prompt: "initial brief",
					cwd: "/",
					sandbox: "read",
					attachSteering: (target) => {
						const detach = liveSession.attach({
							turnId: target.turnId,
							send: (text) => steerTurn({ ...connection, terminated: Promise.resolve() }, target, target.turnId, text),
						});
						attached.reach();
						return detach;
					},
					settleSteering: liveSession.settle,
				},
			);
			for await (const event of events) {
				if (event.kind === "turn.finished") break;
			}
			return completed;
		},
	});
	await attached.promise;
	const feedback = liveSessions.steer("latest", "追加指示");
	await sent.promise;
	route?.({ method: "turn/completed", params: { threadId: "thread", turn: { id: "live-turn", status: "completed" } } });
	acknowledge.reach();
	assert.deepEqual(await feedback, { status: "applied", runId: run.runId });
	assert.deepEqual((await outcome).steering, [{ turn: 1, status: "applied" }]);
});

test("exec steering defers to the next prompt and persists only final delivery states", async () => {
	const liveSessions = createLiveSessions();
	const pending: number[] = [];
	liveSessions.subscribe((count) => pending.push(count));
	const outcome = await runTaskSession(undefined, {
		run,
		liveSessions,
		attempt: async ({ turn, prompt, resume }) => {
			if (turn > 1) {
				assert.match(prompt ?? "", /继续核对/);
				assert.equal(resume, "thread");
			}
			assert.deepEqual(await liveSessions.steer(run.runId, "继续核对"), { status: "deferred", runId: run.runId });
			return completed;
		},
	});
	assert.equal(outcome.turns, 4);
	assert.ok(pending.includes(1));
	assert.equal(pending.at(-1), 0);
	assert.deepEqual(buildReceipt(run.runId, outcome)?.steering, [
		{ turn: 2, status: "applied" },
		{ turn: 3, status: "applied" },
		{ turn: 4, status: "applied" },
		{ turn: 4, status: "dropped", reason: "session reached the turn limit" },
	]);

	const launchFailure = await runTaskSession(undefined, {
		run,
		liveSessions,
		attempt: async ({ turn, prompt }) => {
			if (turn === 1) {
				await liveSessions.steer(run.runId, "只在成功启动时投递");
				return completed;
			}
			assert.match(prompt ?? "", /只在成功启动时投递/);
			return { ...completed, status: "failed", error: "spawn failed" };
		},
	});
	assert.deepEqual(buildReceipt(run.runId, launchFailure)?.steering, [
		{ turn: 2, status: "dropped", reason: "session ended with status failed" },
	]);
});

test("live steering rejects an expectedTurnId mismatch before sending or queueing", async () => {
	const registry = createLiveSessions();
	const queue = createSteeringQueue();
	const session = registry.open(run.runId, queue, () => assert.fail("unexpected delivery outcome"));
	session.attach({ turnId: "current-turn", send: async () => assert.fail("unexpected RPC") });
	await assert.rejects(registry.steer(run.runId, "过期指示", "previous-turn"), /expected turn previous-turn, active turn current-turn/);
	assert.equal(queue.pending(), 0);
	session.close();
});
