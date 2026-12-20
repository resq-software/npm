/**
 * Copyright 2026 ResQ Systems, Inc.
 * SPDX-License-Identifier: Apache-2.0
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @fileoverview Picks a readable foreground color (`#000` or `#fff`) for any CSS
 * color by comparing WCAG contrast ratios, so overlaid text stays legible against
 * arbitrary backgrounds.
 *
 * @module @resq-systems/ui/lib/get-contrasting-color
 */

import type { Channel, Rgb } from "./get-contrasting-color.types.js";

/**
 * Clamp an arbitrary number to a valid {@link Channel} (integer, `0–255`). Used
 * at the parse boundary where the value is provably in range but typed `number`.
 */
const toChannel = (n: number): Channel =>
	(n < 0 ? 0 : n > 255 ? 255 : Math.round(n)) as Channel;

/**
 * Returns whichever of `"#000000"` and `"#ffffff"` has the higher WCAG 2.x
 * contrast ratio against the input color, useful for ensuring text or UI
 * elements remain visible against varying backgrounds.
 *
 * Requires a DOM: it normalizes `col` through a detached `<canvas>` 2D context
 * (`document.createElement`), so it returns `undefined` in any non-browser
 * environment where `window` is absent. The canvas is transient — nothing is
 * attached to the document and no state persists across calls.
 *
 * Never throws: an unparseable or unsupported `col`, or a missing canvas
 * context, silently falls back to `"#ffffff"` rather than surfacing an error.
 *
 * @param col - The input color (any valid CSS color string, e.g. `"#f00"`,
 *   `"rgb(255,0,0)"`, `"blue"`).
 * @returns `"#000000"` when dark text reads best (light background) or
 *   `"#ffffff"` when light text reads best (dark background); the sentinel
 *   `undefined` when called during server-side rendering (no `window`).
 *   Unparseable input resolves to `"#ffffff"`.
 * @example
 * ```ts
 * getContrastingColor('#FFFFFF'); // → "#000000"
 * getContrastingColor('navy');    // → "#ffffff"
 * ```
 * @see https://www.w3.org/TR/WCAG21/#dfn-contrast-ratio
 */
export function getContrastingColor(col: string) {
	if (typeof window === "undefined") {
		return;
	}
	const useBlack = getColor(hexToRgb(standardizeColor(col)));
	return useBlack ? "#000000" : "#ffffff";
}

/**
 * Determines if black or white text provides the higher WCAG contrast ratio over a
 * given RGB color, by comparing relative luminance with the black/white crossover.
 *
 * @param {RGB} rgb - The color to evaluate as RGB object or null
 * @returns {boolean | undefined} True if black should be used, false if white; undefined if rgb is invalid
 * @see https://www.w3.org/WAI/ER/WD-AERT/#color-contrast
 */
function getColor(rgb: Rgb | null): boolean | undefined {
	if (!rgb) {
		return undefined;
	}

	// WCAG 2.x relative luminance on linearised sRGB. A zero channel is a valid
	// value, so it is never treated as "absent". Black wins exactly when its
	// contrast ratio beats white's, i.e. above the crossover luminance.
	const luminance =
		0.2126 * linearize(rgb.r) + 0.7152 * linearize(rgb.g) + 0.0722 * linearize(rgb.b);
	return luminance > BLACK_WHITE_CROSSOVER;
}

/** Decode one gamma-encoded 8-bit sRGB channel to linear light (0–1). */
function linearize(channel: number): number {
	const c = channel / 255;
	return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

/**
 * Relative luminance at which black and white text have equal WCAG contrast:
 * `(L + 0.05) / 0.05 = 1.05 / (L + 0.05)`, so `L = sqrt(1.05 * 0.05) - 0.05`.
 */
const BLACK_WHITE_CROSSOVER = Math.sqrt(1.05 * 0.05) - 0.05;

/**
 * Standardizes any valid CSS color string to its computed form (e.g. converts "red" to "#ff0000").
 * Uses Canvas 2D context for browser-based color parsing.
 *
 * @param str - CSS color input.
 * @returns The standardized hex color string, or an empty string when the
 *   canvas 2D context is unavailable. Does not throw: an invalid `str` is
 *   ignored by the canvas and the previous `fillStyle` is returned instead.
 */
function standardizeColor(str: string): string {
	const ctx = document.createElement("canvas").getContext("2d");
	if (!ctx) {
		return "";
	}

	ctx.fillStyle = str;
	return ctx.fillStyle;
}

/**
 * Converts a hex color code string into an { r, g, b } RGB object.
 * Accepts both shorthand ("#f00") and full ("#ff0000") hex formats.
 *
 * @param {string} hex - The hex color string (with or without '#')
 * @returns {RGB} The parsed RGB object, or null if parsing fails
 * @example
 * ```ts
 * hexToRgb('#03f'); // { r: 0, g: 51, b: 255 }
 * hexToRgb('336699'); // { r: 51, g: 102, b: 153 }
 * ```
 */
function hexToRgb(hex: string): Rgb | null {
	// Expand shorthand form (e.g. "03F") to full form (e.g. "0033FF")
	const shorthandRegex = /^#?([a-f\d])([a-f\d])([a-f\d])$/i;
	const expanded = hex.replace(shorthandRegex, (_, r, g, b) => r + r + g + g + b + b);

	const result = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(expanded);
	return result
		? {
				r: toChannel(Number.parseInt(result[1] ?? "0", 16)),
				g: toChannel(Number.parseInt(result[2] ?? "0", 16)),
				b: toChannel(Number.parseInt(result[3] ?? "0", 16)),
			}
		: null;
}
