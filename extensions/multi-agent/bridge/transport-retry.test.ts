import assert from "node:assert/strict";
import { test } from "node:test";
import { retryAfterMs, transportRetryDelay } from "./termination.js";

test("retry delay honors Retry-After seconds and HTTP dates", () => {
	assert.equal(retryAfterMs("429 rate limit; Retry-After: 2"), 2000);
	assert.equal(retryAfterMs("retry-after=Wed, 21 Oct 2015 07:28:00 GMT", Date.parse("Wed, 21 Oct 2015 07:27:59 GMT")), 1000);
	assert.equal(transportRetryDelay(2, 4500), 4500);
});

test("exponential retry delay applies bounded jitter", () => {
	assert.equal(transportRetryDelay(1, undefined, 0), 750);
	assert.equal(transportRetryDelay(2, undefined, 1), 2500);
});
