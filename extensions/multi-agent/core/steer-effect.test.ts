import assert from "node:assert/strict";
import { test } from "node:test";
import { classifySteerEffect, type SteerObservation } from "./steer-effect.js";

function observation(eventId: string, tools?: number): SteerObservation {
	return { eventId, payload: { tools } };
}

test("steer effect: 最终工具数大于基线时计为 applied", () => {
	assert.deepEqual(classifySteerEffect([observation("steer-applied", 2)], 3), {
		total: 1,
		applied: 1,
		noVisibleEffect: 0,
		unknown: 0,
	});
});

test("steer effect: 最终工具数等于基线时计为 noVisibleEffect", () => {
	assert.deepEqual(classifySteerEffect([observation("steer-unchanged", 2)], 2), {
		total: 1,
		applied: 0,
		noVisibleEffect: 1,
		unknown: 0,
	});
});

test("steer effect: 没有工具基线时计为 unknown 且不计入 applied", () => {
	assert.deepEqual(classifySteerEffect([observation("steer-unknown")], 3), {
		total: 1,
		applied: 0,
		noVisibleEffect: 0,
		unknown: 1,
	});
});

test("steer effect: 同一 eventId 重放只计一次", () => {
	const delivered = observation("steer-idempotent", 1);
	assert.deepEqual(classifySteerEffect([delivered, delivered], 2), {
		total: 1,
		applied: 1,
		noVisibleEffect: 0,
		unknown: 0,
	});
});
