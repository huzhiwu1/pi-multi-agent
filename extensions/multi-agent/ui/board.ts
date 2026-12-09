import type { BridgeEvents } from "../bridge/bridge-events.js";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentName, Board, BoardState } from "../core/types.js";
import { WIDGET_ON, WIDGET_ROWS } from "../core/config.js";
import { formatAgentTarget } from "../core/agents-config.js";

export function createBoard(getCtx: () => ExtensionContext | undefined, store: BoardState, isolateErrors = false): Board {
	function boardDraw(): void {
		const ui: any = (getCtx() as any)?.ui;
		if (!WIDGET_ON || !ui || typeof ui.setWidget !== "function") return;
		if (!store.boardRows.size) {
			ui.setWidget("agents", undefined);
			return;
		}
		const now = Date.now();
		const rows = [...store.boardRows.values()].slice(-WIDGET_ROWS);
		const lines = rows.map((r) => {
			const tag = r.target ? ` [${r.target}]` : "";
			if (r.done)
				return `${r.done.status === "completed" ? "✓" : "✗"} ${r.agent}${tag} ${r.label} · ${(r.done.ms / 1000).toFixed(0)}s · ${r.done.status}`;
			const bits = [`● ${r.agent}${tag} ${r.label} · ${((now - r.startedAt) / 1000).toFixed(0)}s`];
			if (r.tools) bits.push(`${r.tools} 次工具`);
			const silent = Math.round((now - r.lastOutputAt) / 1000);
			if (silent > 30) bits.push(`静默 ${silent}s`);
			bits.push(r.lastAction.slice(0, 80));
			return bits.join(" · ");
		});
		const extra = store.boardRows.size > rows.length ? ` · 另有 ${store.boardRows.size - rows.length} 个` : "";
		ui.setWidget("agents", [`agents ${store.boardRows.size} 个${extra}`, ...lines], { placement: "belowEditor" });
	}

	function boardFlush(): void {
		// Stream events arrive in bursts. Keep the first 400 ms deadline so sustained output cannot starve redraws.
		if (store.boardTimer) return;
		store.boardTimer = setTimeout(() => {
			store.boardTimer = undefined;
			if (!isolateErrors) boardDraw();
			else {
				try {
					boardDraw();
				} catch {
					/* UI failures do not affect execution. */
				}
			}
		}, 400);
		// A pending redraw should never keep an otherwise finished session alive.
		store.boardTimer.unref?.();
	}

	function boardAdd(id: string, agent: AgentName, label: string, target?: string): void {
		store.boardRows.set(id, {
			id,
			agent,
			label,
			target,
			startedAt: Date.now(),
			lastAction: "启动",
			lastOutputAt: Date.now(),
			tools: 0,
		});
		boardFlush();
	}

	function boardAction(id: string, text: string, tools?: number, lastOutputAt?: number): void {
		const r = store.boardRows.get(id);
		if (!r) return;
		if (text) r.lastAction = text.replace(/\s+/g, " ").trim();
		if (lastOutputAt) r.lastOutputAt = lastOutputAt;
		else r.lastOutputAt = Date.now();
		if (tools !== undefined) r.tools = tools;
		boardFlush();
	}

	function boardDone(id: string, status: string, ms: number): void {
		const r = store.boardRows.get(id);
		if (!r) return;
		r.done = { status, ms };
		boardFlush();
		const t = setTimeout(() => {
			store.boardRows.delete(id);
			if (!isolateErrors) boardDraw();
			else {
				try {
					boardDraw();
				} catch {
					/* UI failures do not affect execution. */
				}
			}
		}, 8000);
		t.unref?.();
	}

	return { boardDraw, boardFlush, boardAdd, boardAction, boardDone };
}

/** 看板里的档位串：桥显式传了档位就用它，否则回落到 CLI 自己配置里的真实模型。 */
function describeStartedTarget(
	agent: AgentName | undefined,
	profile: string | undefined,
	model: string | undefined,
	effort: string | undefined,
): string | undefined {
	if (!agent) return undefined;
	return formatAgentTarget(agent, { profile, model, effort });
}

export function subscribeBoard(board: Board, events: BridgeEvents): () => void {
	return events.subscribe((event) => {
		const p = event.payload;
		if (event.type === "started")
			board.boardAdd(
				event.runId,
				p.agent ?? "codex",
				p.label ?? event.runId,
				describeStartedTarget(p.agent, p.profile, p.model, p.effort),
			);
		else if (event.type === "progress") board.boardAction(event.runId, p.text ?? "", p.tools);
		else board.boardDone(event.runId, p.status ?? "failed", p.durationMs ?? 0);
	});
}
