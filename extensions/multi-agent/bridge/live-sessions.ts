/**
 * Keeps steer targets local to the Pi session that owns their transport.
 * The session loop owns delivery history. Adapters lend a target only for
 * its active lifetime, and the UI reads pending counts without opening runs.
 */
type Delivery = { turnId?: string; send(text: string, expectedTurnId?: string): Promise<void> };
type Feedback = { status: "applied" | "deferred"; runId: string } | { status: "dropped"; runId: string; reason: string };

export function createLiveSessions() {
	const sessions = new Map<string, ReturnType<typeof open>>();
	const listeners = new Set<(pending: number) => void>();
	const pending = () => [...sessions.values()].reduce((count, session) => count + session.pending(), 0);
	const notify = () => {
		const count = pending();
		for (const listener of listeners) {
			try {
				listener(count);
			} catch {
				// Display failures cannot undo queue admission or interrupt a turn.
			}
		}
	};

	function open(runId: string, queue: { push(text: string): void; pending(): number }, record: (reason?: string) => void) {
		let target: Delivery | undefined;
		let active = true;
		const inFlight = new Set<Promise<Feedback>>();
		const session = {
			pending: queue.pending,
			attach(delivery: Delivery) {
				target = delivery;
				// A stale cleanup must not detach a replacement transport.
				return () => {
					if (target === delivery) target = undefined;
				};
			},
			async steer(text: string, expectedTurnId?: string): Promise<Feedback> {
				if (!active) return dropped(runId);
				const delivery = target;
				if (expectedTurnId !== undefined && expectedTurnId !== delivery?.turnId)
					throw new Error(`Cannot steer: expected turn ${expectedTurnId}, active turn ${delivery?.turnId ?? "none"}`);
				if (!delivery) {
					queue.push(text);
					notify();
					return { status: "deferred", runId };
				}
				const deliveryResult = (async (): Promise<Feedback> => {
					try {
						await delivery.send(text, expectedTurnId ?? delivery.turnId);
					} catch (error) {
						record(error instanceof Error ? error.message : String(error));
						throw error;
					}
					record();
					return { status: "applied", runId };
				})();
				inFlight.add(deliveryResult);
				try {
					return await deliveryResult;
				} finally {
					inFlight.delete(deliveryResult);
				}
			},
			// Wait for acknowledgements belonging to this turn before advancing its receipt ordinal.
			settle: () => Promise.allSettled(inFlight),
			close() {
				active = false;
				target = undefined;
				if (sessions.get(runId) === session) sessions.delete(runId);
				notify();
			},
		};
		sessions.delete(runId);
		sessions.set(runId, session);
		notify();
		return session;
	}

	function dropped(runId: string): Feedback {
		return { status: "dropped", runId, reason: "run 已终态或当前 Pi 会话没有可投递的 run" };
	}

	return {
		open,
		async steer(runRef: string, text: string, expectedTurnId?: string): Promise<Feedback> {
			const runId = runRef === "latest" ? ([...sessions.keys()].at(-1) ?? runRef) : runRef;
			return sessions.get(runId)?.steer(text, expectedTurnId) ?? dropped(runId);
		},
		subscribe(listener: (count: number) => void) {
			listeners.add(listener);
			listener(pending());
			return () => listeners.delete(listener);
		},
		notify,
	};
}

export type LiveSessions = ReturnType<typeof createLiveSessions>;
export type LiveSession = ReturnType<LiveSessions["open"]>;
