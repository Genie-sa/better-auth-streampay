import { describe, expect, it } from "vitest";
import {
	chargeSearchPeriod,
	TAP_REPLAY_WINDOW_MS,
} from "../../../../src/payments/providers/tap/provider";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = Date.parse("2026-12-03T12:00:00.000Z");

describe("chargeSearchPeriod", () => {
	// Every upper bound gets the hour of skew allowance, so it lies in this server's future (Tap's
	// sandbox accepted a `to` one hour and one day ahead).
	const rolling = { from: NOW + HOUR - 30 * DAY, to: NOW + HOUR };

	it("searches the 30 days ending an hour past now without a request time", () => {
		expect(chargeSearchPeriod(undefined, NOW)).toEqual(rolling);
	});

	it("covers the first send and every replay, with an hour of slack on each side", () => {
		const started = NOW - 3 * DAY;
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: started + TAP_REPLAY_WINDOW_MS + HOUR,
		});
	});

	it("ends an hour past now while the replay window is still open", () => {
		const started = NOW - 2 * HOUR;
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: NOW + HOUR,
		});
	});

	it("reaches a request older than 30 days, which a rolling period would miss", () => {
		const started = NOW - 45 * DAY;
		const period = chargeSearchPeriod(new Date(started).toISOString(), NOW);
		expect(period.from).toBe(started - HOUR);
		expect(period.to - period.from).toBeLessThan(31 * DAY);
	});

	it("falls back to the rolling period for an unreadable or future time", () => {
		expect(chargeSearchPeriod("not a date", NOW)).toEqual(rolling);
		expect(chargeSearchPeriod(new Date(NOW + 2 * HOUR).toISOString(), NOW)).toEqual(rolling);
	});

	it("tolerates a first request stamped slightly ahead of this server's clock", () => {
		const started = NOW + 10 * 60 * 1000;
		// It never ends before the first request plus the skew allowance.
		expect(chargeSearchPeriod(new Date(started).toISOString(), NOW)).toEqual({
			from: started - HOUR,
			to: started + HOUR,
		});
	});
});
