// Copyright 2026 ResQ Systems, Inc.
// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from "vitest";

import { contrastRatio, relativeLuminance, toLinearRGB } from "./contrast-audit";
import { getContrastingColor } from "./get-contrasting-color";

/** jsdom has no canvas, so stand in for the browser's colour normalisation. */
function stubCanvas(): void {
	vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => {
		let style = "#000000";
		return {
			get fillStyle() {
				return style;
			},
			set fillStyle(value: string) {
				if (/^#[0-9a-f]{6}$/i.test(value)) style = value.toLowerCase();
			},
		} as unknown as CanvasRenderingContext2D;
	});
}

function ratioAgainst(background: string, foreground: string): number {
	return contrastRatio(
		relativeLuminance(toLinearRGB(background)),
		relativeLuminance(toLinearRGB(foreground)),
	);
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("getContrastingColor", () => {
	it.each([
		["#ff0000", "#000000"],
		["#00d70a", "#000000"],
		["#ffffff", "#000000"],
		["#000000", "#ffffff"],
		["#000080", "#ffffff"],
	])("picks %s -> %s", (background, expected) => {
		stubCanvas();

		expect(getContrastingColor(background)).toBe(expected);
	});

	it("never returns the lower-contrast option across the colour cube", () => {
		stubCanvas();
		const hex = (n: number) => n.toString(16).padStart(2, "0");

		for (let r = 0; r < 256; r += 15) {
			for (let g = 0; g < 256; g += 15) {
				for (let b = 0; b < 256; b += 15) {
					const background = `#${hex(r)}${hex(g)}${hex(b)}`;
					const chosen = getContrastingColor(background) ?? "";
					const other = chosen === "#000000" ? "#ffffff" : "#000000";

					expect(ratioAgainst(background, chosen)).toBeGreaterThanOrEqual(
						ratioAgainst(background, other) - 1e-9,
					);
				}
			}
		}
	});
});
