import { describe, expect, it } from "vitest";
import { StreamPayAmount } from "../src/utils/amount";

describe("StreamPayAmount.toHalalat", () => {
	it("parses exact SAR strings to integer halalat", () => {
		expect(StreamPayAmount.toHalalat("10.50")).toBe(1050);
		expect(StreamPayAmount.toHalalat("99.99")).toBe(9999);
		expect(StreamPayAmount.toHalalat("10.500")).toBe(1050);
	});

	it("converts a plain SAR number to integer halalat", () => {
		expect(StreamPayAmount.toHalalat(10.5)).toBe(1050);
	});

	it("handles zero", () => {
		expect(StreamPayAmount.toHalalat(0)).toBe(0);
		expect(StreamPayAmount.toHalalat("0.00")).toBe(0);
	});

	it("accepts negative values (refunds are negative amounts)", () => {
		expect(StreamPayAmount.toHalalat("-5.25")).toBe(-525);
	});

	it("accepts an explicit plus sign", () => {
		expect(StreamPayAmount.toHalalat("+5")).toBe(500);
	});

	it("rejects values that are not exact SAR amounts", () => {
		for (const sar of [
			"",
			"   ",
			"\n",
			"0x1A",
			"0b11",
			"0o7",
			"abc",
			".5",
			"5.",
			"1e2",
			" 10.50 ",
			"12.345",
			1.005,
			10.005,
			-1.005,
			0.1 + 0.2,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			Number.MAX_SAFE_INTEGER,
		] as const) {
			const shown = typeof sar === "string" ? JSON.stringify(sar) : String(sar);
			expect(() => StreamPayAmount.toHalalat(sar)).toThrow(RangeError);
			expect(() => StreamPayAmount.toHalalat(sar)).toThrow(`invalid SAR value ${shown}`);
		}
	});
});

describe("StreamPayAmount.toSAR", () => {
	it("formats integer halalat to a fixed-2-decimal SAR string", () => {
		expect(StreamPayAmount.toSAR(1050)).toBe("10.50");
		expect(StreamPayAmount.toSAR(100)).toBe("1.00");
		expect(StreamPayAmount.toSAR(0)).toBe("0.00");
		expect(StreamPayAmount.toSAR(-525)).toBe("-5.25");
	});

	it("pads short amounts with a leading zero", () => {
		expect(StreamPayAmount.toSAR(5)).toBe("0.05");
		expect(StreamPayAmount.toSAR(99)).toBe("0.99");
	});

	it("rejects non-integer halalat inputs", () => {
		expect(() => StreamPayAmount.toSAR(1.5)).toThrow(RangeError);
		expect(() => StreamPayAmount.toSAR(Number.NaN)).toThrow(RangeError);
		expect(() => StreamPayAmount.toSAR(Number.POSITIVE_INFINITY)).toThrow(RangeError);
	});

	it("round-trips with toHalalat for SAR strings with 2 decimals", () => {
		for (const sar of ["0.00", "0.05", "1.00", "10.50", "999.99"]) {
			expect(StreamPayAmount.toSAR(StreamPayAmount.toHalalat(sar))).toBe(sar);
		}
	});
});
