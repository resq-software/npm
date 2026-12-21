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
 * @fileoverview TelemetryChart — a time series that refuses to invent data, with
 * the number an operator actually reads printed beside it.
 *
 * Four things separate this from a general-purpose charting component:
 *
 * 1. **Gaps are gaps.** When the link drops for thirty seconds, a chart library
 *    joins the sample before to the sample after with a straight line. That
 *    line is a claim about readings the vehicle never sent. Here a dropout
 *    breaks the path, so absent data looks absent.
 * 2. **Spikes survive downsampling.** Above the point budget the series is
 *    bucketed and each bucket contributes its minimum *and* maximum, in the
 *    order they occurred. Averaging would erase the one-sample overcurrent that
 *    is the entire reason someone opened the chart.
 * 3. **Element count is bounded.** The whole series is one `<path>` whatever
 *    the sample count, because a console runs a dozen of these at once and
 *    per-sample DOM nodes are how a dashboard stops answering the keyboard.
 * 4. **The trace carries digits.** The plot stretches to its container and does
 *    not preserve aspect ratio, so any glyph placed inside it would be squashed
 *    or drawn out by whatever width the panel happens to have. The latest value,
 *    its unit and the axis bounds are therefore HTML *beside* the trace. Before
 *    that, everything this component knew was in its `aria-label` alone: a
 *    sighted operator could see the shape of the pack voltage and could not read
 *    what it was.
 *
 * The caller owns the ring buffer; this renders whatever window it is handed.
 * Stateless, hook-free — no charting dependency reaches the console.
 *
 * @module @resq-systems/ui/components/telemetry-chart/telemetry-chart
 */

import type * as React from "react";

import { cn } from "../../lib/utils.js";

//#region Constants

/** Plot area in user units. Wide and short, as a sparkline strip should be. */
const VIEW_WIDTH = 300;
const VIEW_HEIGHT = 100;

/**
 * Points the path may contain. Bounded so a 10 Hz feed over an hour renders in
 * the same time as a one-minute window.
 */
const MAX_POINTS = 240;

/** Bands rendered; anything beyond is dropped rather than silently stacking. */
const MAX_BANDS = 4;

/** Room left past a band edge that defines an axis bound, as a fraction of span. */
const BAND_HEADROOM = 0.1;

/** A y-range of zero cannot be scaled, so it is padded by this much. */
const FLAT_RANGE_PAD = 0.5;

/** Nominal intervals of silence that constitute a dropout, not a slow feed. */
const GAP_INTERVALS = 4;

/**
 * Magnitudes at or above which a printed figure sheds a decimal place. A 480
 * amp bus current does not want hundredths; a 0.42 volt cell delta cannot spare
 * them.
 */
const COARSE_MAGNITUDE = 100;
const MEDIUM_MAGNITUDE = 10;

/** Stands in for a figure the feed has not supplied. */
const NO_READING = "—";

/**
 * Quantile used to estimate the feed's nominal period.
 *
 * Deliberately not the median. A dropout can only ever make an interval
 * *longer*, never shorter, so the median is safe only while fewer than half the
 * intervals are outages — and a link bad enough to break that is precisely the
 * one whose dropouts must not be hidden. A low quantile keeps the estimate
 * anchored to the feed's healthy rate however ragged the window becomes.
 */
const NOMINAL_QUANTILE = 0.25;

const BAND_TONE = {
	critical: "fill-destructive/15",
	warning: "fill-warning/15",
} as const;

//#endregion

//#region Types

/** One reading. `value` absent or non-finite means the vehicle sent nothing. */
export interface ChartSample {
	/** Epoch milliseconds. Used only for x-position and gap detection. */
	t: number;
	value?: number;
}

/** A shaded region of the value axis, e.g. "above 46 volts is critical". */
export interface ThresholdBand {
	/** Lower edge; omit for an open-ended band running to the axis minimum. */
	from?: number;
	/** Upper edge; omit for an open-ended band running to the axis maximum. */
	to?: number;
	severity: "warning" | "critical";
}

export interface TelemetryChartProps extends React.ComponentProps<"div"> {
	samples?: readonly ChartSample[];
	/** Fixed axis minimum. Defaults to the data's own minimum. */
	min?: number;
	/** Fixed axis maximum. Defaults to the data's own maximum. */
	max?: number;
	/**
	 * Silence longer than this is a dropout. Defaults to four times the feed's
	 * nominal period, so a 1 Hz feed and a 50 Hz feed each get a sensible
	 * threshold without the caller having to state one.
	 */
	gapMs?: number;
	/**
	 * Width of the time axis, measured back from `now`. Ignored unless `now` is
	 * given too, since a window with no anchor cannot be placed.
	 *
	 * Without it the axis fits itself to the data, which means the newest reading
	 * always lands on the right-hand edge — so a feed that stopped forty seconds
	 * ago draws a confident trace right up to the present and looks identical to
	 * one still reporting. Pin the window and that same feed visibly stops short,
	 * leaving the silence on screen at the width it actually occupied.
	 */
	windowMs?: number;
	/**
	 * The instant the right-hand edge stands for. Pair with `windowMs`.
	 *
	 * A prop rather than a clock read here: this component holds no timer and
	 * could not re-render itself as the window slid, so the time belongs to
	 * whatever render loop already drives the panel.
	 */
	now?: number;
	bands?: readonly ThresholdBand[];
	/** Unit for the readout and the accessible summary, e.g. `"volts"`. */
	unit?: string;
	/** What the series measures, e.g. `"Pack voltage"`. */
	name?: string;
	stale?: boolean;
	/** Overrides the auto-generated `aria-label`. */
	label?: string;
}

//#endregion

//#region Data preparation

/** A sample that actually carries a reading. */
interface Reading {
	t: number;
	value: number;
}

/** A reading chosen for drawing, plus whether it starts a new stroke. */
interface Point extends Reading {
	/** True when a dropout separates this point from the one drawn before it. */
	broken: boolean;
}

/**
 * Keep only plottable samples, in time order.
 *
 * The sort is not optional: telemetry genuinely arrives out of order — UDP
 * reordering, a merge of two sources, a replayed backlog — and plotting that
 * unsorted would draw the series backwards through itself. But a feed that is
 * already in order is the common case, so ordering is checked during the filter
 * pass the function already performs and the sort is skipped when there is
 * nothing to reorder.
 */
function readingsOf(samples: readonly ChartSample[]): Reading[] {
	const kept: Reading[] = [];
	let ordered = true;
	let last = Number.NEGATIVE_INFINITY;

	for (const sample of samples) {
		if (!Number.isFinite(sample.t)) continue;
		if (sample.value === undefined || !Number.isFinite(sample.value)) continue;
		if (sample.t < last) ordered = false;
		last = sample.t;
		kept.push({ t: sample.t, value: sample.value });
	}

	// Sorting the array this loop produced, so the caller's stays untouched.
	return ordered ? kept : kept.sort((left, right) => left.t - right.t);
}

/** Estimate the feed's healthy period from a low quantile of its intervals. */
function nominalInterval(readings: readonly Reading[]): number {
	if (readings.length < 2) return 0;

	// Zero-length intervals (duplicate or batched timestamps, merged sources)
	// say nothing about the feed's period. Left in, enough of them drive the
	// quantile to 0 and silently switch dropout detection off.
	const deltas: number[] = [];
	for (let index = 1; index < readings.length; index += 1) {
		const delta = (readings[index]?.t ?? 0) - (readings[index - 1]?.t ?? 0);
		if (delta > 0) deltas.push(delta);
	}
	if (deltas.length === 0) return 0;
	deltas.sort((left, right) => left - right);
	return deltas[Math.floor((deltas.length - 1) * NOMINAL_QUANTILE)] ?? 0;
}

/**
 * For each reading, how many dropouts precede it.
 *
 * Computed across the *whole* series, before any downsampling, so a bucket
 * boundary can never be mistaken for an outage and an outage can never be
 * swallowed by a bucket.
 */
function gapPrefix(readings: readonly Reading[], gapMs: number): number[] {
	const prefix: number[] = [0];
	for (let index = 1; index < readings.length; index += 1) {
		const delta = (readings[index]?.t ?? 0) - (readings[index - 1]?.t ?? 0);
		const isGap = gapMs > 0 && delta > gapMs;
		prefix.push((prefix[index - 1] ?? 0) + (isGap ? 1 : 0));
	}
	return prefix;
}

/** Indices of the readings worth drawing, at most `MAX_POINTS` of them. */
function chooseIndices(readings: readonly Reading[]): number[] {
	if (readings.length <= MAX_POINTS) return readings.map((_unused, index) => index);

	const buckets = Math.floor(MAX_POINTS / 2);
	const size = readings.length / buckets;
	const chosen: number[] = [];

	for (let bucket = 0; bucket < buckets; bucket += 1) {
		const start = Math.floor(bucket * size);
		const end = Math.min(readings.length, Math.floor((bucket + 1) * size));
		if (start >= end) continue;

		let lowest = start;
		let highest = start;
		for (let index = start + 1; index < end; index += 1) {
			const value = readings[index]?.value ?? 0;
			if (value < (readings[lowest]?.value ?? 0)) lowest = index;
			if (value > (readings[highest]?.value ?? 0)) highest = index;
		}

		// Occurrence order keeps the line's direction honest, and keeps the chosen
		// indices monotonic so gap counting stays a simple prefix difference.
		if (lowest <= highest) chosen.push(lowest, highest);
		else chosen.push(highest, lowest);
	}

	return chosen;
}

/**
 * Reduce the series to drawable points, each knowing whether it starts anew,
 * plus the exact number of dropouts in the window.
 *
 * The count comes from the prefix over the *whole* series, not from the number
 * of stroke breaks. Two outages falling between the same pair of drawn points
 * produce one break, and reporting one dropout for two would understate exactly
 * what the operator needs to know. So in a downsampled window the spoken count
 * can legitimately exceed the number of visible breaks.
 */
function toPoints(readings: readonly Reading[], gapMs: number): { points: Point[]; gaps: number } {
	const prefix = gapPrefix(readings, gapMs);
	const points: Point[] = [];
	let previous: number | undefined;

	for (const index of chooseIndices(readings)) {
		const reading = readings[index];
		if (reading === undefined) continue;

		// A dropout anywhere between the last drawn point and this one breaks the
		// stroke, even if both ends of the outage were bucketed away.
		const broken = previous === undefined || (prefix[index] ?? 0) - (prefix[previous] ?? 0) > 0;
		points.push({ broken, t: reading.t, value: reading.value });
		previous = index;
	}

	return { gaps: prefix[prefix.length - 1] ?? 0, points };
}

//#endregion

//#region Geometry

/** The horizontal domain: which instants the left and right edges stand for. */
interface TimeSpan {
	first: number;
	last: number;
}

interface Scale extends TimeSpan {
	low: number;
	high: number;
}

/**
 * Choose the time axis: the caller's window when it is anchored, else the data.
 *
 * Fitting to the data is what makes a dead feed look alive — the newest sample
 * lands flush against the right edge whether it arrived this second or last
 * minute. A pinned window puts the silence on screen instead.
 */
function timeSpanOf(readings: readonly Reading[], windowMs?: number, now?: number): TimeSpan {
	if (Number.isFinite(windowMs) && Number.isFinite(now) && (windowMs as number) > 0) {
		return { first: (now as number) - (windowMs as number), last: now as number };
	}
	return { first: readings[0]?.t ?? 0, last: readings[readings.length - 1]?.t ?? 1 };
}

/**
 * Lowest and highest reading, in one pass.
 *
 * Not `Math.min(...values)`: the caller owns the ring buffer, so its length is
 * unbounded here, and a spread passes one argument per element. Past the
 * engine's argument limit that throws `RangeError` and takes down the render of
 * the whole panel — a chart that kills the console when the window gets long is
 * worse than no chart.
 */
interface Extremes {
	low: number;
	high: number;
}

function extremesOf(readings: readonly Reading[]): Extremes {
	if (readings.length === 0) return { high: 1, low: 0 };

	let low = Number.POSITIVE_INFINITY;
	let high = Number.NEGATIVE_INFINITY;
	for (const reading of readings) {
		if (reading.value < low) low = reading.value;
		if (reading.value > high) high = reading.value;
	}
	return { high, low };
}

/** Work out the axis ranges, honouring caller-fixed bounds. */
function scaleOf(
	span: TimeSpan,
	extremes: Extremes,
	bands: readonly ThresholdBand[],
	min?: number,
	max?: number,
): Scale {
	const { low: dataLow, high: dataHigh } = extremes;

	let low = Number.isFinite(min) ? (min as number) : dataLow;
	let high = Number.isFinite(max) ? (max as number) : dataHigh;

	// Threshold edges participate in an auto-fitted domain. Without this a band
	// is by definition outside the data range — that is what a threshold IS — so
	// it computed zero height and never drew. A caller who fixes a bound keeps it
	// exactly; only the automatic side moves.
	let bandSetLow = false;
	let bandSetHigh = false;
	for (const band of bands) {
		for (const edge of [band.from, band.to]) {
			if (!Number.isFinite(edge)) continue;
			const value = edge as number;
			if (!Number.isFinite(min) && value < low) {
				low = value;
				bandSetLow = true;
			}
			if (!Number.isFinite(max) && value > high) {
				high = value;
				bandSetHigh = true;
			}
		}
	}

	// An open-ended band runs from its edge to the bound, so if its edge IS the
	// bound it has no area and stays invisible — which is what happened before.
	// Give the side a band defined a little room past it.
	if (bandSetLow || bandSetHigh) {
		const headroom = Math.max((high - low) * BAND_HEADROOM, FLAT_RANGE_PAD);
		if (bandSetLow) low -= headroom;
		if (bandSetHigh) high += headroom;
	}
	if (high <= low) {
		const minFixed = Number.isFinite(min);
		const maxFixed = Number.isFinite(max);
		if (minFixed && !maxFixed) {
			// The caller's floor sits above every reading. Keep it exactly and open
			// the automatic side above it, so the axis never runs backwards.
			high = low + FLAT_RANGE_PAD;
		} else if (maxFixed && !minFixed) {
			low = high - FLAT_RANGE_PAD;
		} else {
			// A flat series still has to be drawable, and it belongs mid-frame rather
			// than pinned to an edge where it would read as an extreme.
			low -= FLAT_RANGE_PAD;
			high += FLAT_RANGE_PAD;
		}
	}

	return { ...span, high, low };
}

/** Map a value onto the vertical axis, clamped into the plot area. */
function toY(value: number, scale: Scale): number {
	const ratio = (value - scale.low) / (scale.high - scale.low);
	const clamped = Math.min(1, Math.max(0, ratio));
	return VIEW_HEIGHT - clamped * VIEW_HEIGHT;
}

/**
 * Map a timestamp onto the horizontal axis.
 *
 * Deliberately unclamped, unlike `toY`. Under a pinned window a reading older
 * than the window maps outside the frame and the plot `<svg>` clips it away —
 * the root is a `<div>` now, so it is the nested viewport doing the clipping,
 * not the root. That is the honest outcome: the reading is not in this window.
 * Clamping would stack
 * every expired sample against the left edge as a vertical smear that no
 * instrument ever recorded.
 */
function toX(t: number, scale: Scale): number {
	const span = scale.last - scale.first;
	// A window holding one instant has no axis to place it along, so it goes in
	// the middle. Pinning it to an edge would imply a position it does not have.
	if (span <= 0) return VIEW_WIDTH / 2;
	return ((t - scale.first) / span) * VIEW_WIDTH;
}

/**
 * Build one path for the whole series. A dropout emits a fresh `M`, which
 * breaks the stroke instead of drawing a line across data that never arrived.
 *
 * A reading with a dropout on both sides gets a zero-length segment rather than
 * a bare `M`. SVG draws nothing for a moveto that is never followed by a line,
 * so such a reading would vanish silently — and a reading that survived an
 * outage is usually the most diagnostically valuable one in the window. With
 * `stroke-linecap="round"` the zero-length segment renders as a dot, which is
 * what an isolated sample honestly is: a point, not a line.
 */
function buildPath(points: readonly Point[], scale: Scale): string {
	return points
		.map((point, index) => {
			const x = toX(point.t, scale).toFixed(2);
			const y = toY(point.value, scale).toFixed(2);
			if (!point.broken) return `L${x} ${y}`;

			// Isolated when nothing follows, or when what follows starts its own
			// stroke — either way this point would be alone in its subpath.
			const next = points[index + 1];
			const isolated = next === undefined || next.broken;
			return isolated ? `M${x} ${y} L${x} ${y}` : `M${x} ${y}`;
		})
		.join(" ");
}

//#endregion

//#region Readout

/**
 * Decimal places a figure of this size deserves.
 *
 * A reading off a vehicle is a float, and printed unrounded it gives a headline
 * like 24.600000000000001 — fourteen digits an operator has to walk past before
 * reaching the one that changed.
 */
function digitsFor(magnitude: number): number {
	if (magnitude >= COARSE_MAGNITUDE) return 0;
	if (magnitude >= MEDIUM_MAGNITUDE) return 1;
	return 2;
}

/** Summarise the window: a screen reader cannot read a polyline. */
function formatChartLabel(
	readings: readonly Reading[],
	scale: Scale,
	extremes: Extremes,
	gaps: number,
	name?: string,
	unit?: string,
): string {
	const subject = name ?? "Telemetry";
	if (readings.length === 0) return `${subject}, no data`;

	const suffix = unit === undefined ? "" : ` ${unit}`;
	const latest = readings[readings.length - 1]?.value ?? 0;
	const { low: lowest, high: highest } = extremes;
	const parts = [
		`latest ${latest}${suffix}`,
		`range ${lowest} to ${highest}${suffix}`,
		readings.length === 1 ? "1 sample" : `${readings.length} samples`,
	];

	if (gaps > 0) parts.push(gaps === 1 ? "1 dropout" : `${gaps} dropouts`);
	// The axis is mentioned only when it hides part of the data; otherwise it
	// would merely restate the range already given.
	if (scale.low > lowest || scale.high < highest) {
		parts.push(`axis clipped to ${scale.low} to ${scale.high}${suffix}`);
	}

	return `${subject}, ${parts.join(", ")}`;
}

//#endregion

//#region Component

/**
 * A dropout-aware time series with a readable figure.
 *
 * @example
 * ```tsx
 * <TelemetryChart
 *   bands={[{ from: 46, severity: "critical" }]}
 *   max={52}
 *   name="Pack voltage"
 *   samples={window}
 *   unit="volts"
 * />
 * ```
 *
 * @example A window that shows its own silence
 * ```tsx
 * <TelemetryChart name="Pack voltage" now={clock} samples={window} windowMs={120_000} />
 * ```
 */
function TelemetryChart({
	samples,
	min,
	max,
	gapMs,
	windowMs,
	now,
	bands,
	unit,
	name,
	stale,
	label,
	className,
	...props
}: Readonly<TelemetryChartProps>) {
	const readings = readingsOf(samples ?? []);
	// Scanned once and shared: the axis and the spoken summary both need the
	// extremes, and the series can be long enough for a second pass to matter.
	const extremes = extremesOf(readings);
	const scale = scaleOf(timeSpanOf(readings, windowMs, now), extremes, bands ?? [], min, max);
	const threshold = Number.isFinite(gapMs)
		? (gapMs as number)
		: nominalInterval(readings) * GAP_INTERVALS;

	const { points, gaps } = toPoints(readings, threshold);
	const path = buildPath(points, scale);
	const summary = label ?? formatChartLabel(readings, scale, extremes, gaps, name, unit);

	const empty = readings.length === 0;
	const latest = readings[readings.length - 1];
	// Both bounds take their precision from the span rather than from themselves,
	// so the pair reads as one scale: "0" over "100", never "100" over "0.00".
	const boundDigits = digitsFor(scale.high - scale.low);

	return (
		<div
			{...props}
			aria-label={stale === true ? `Stale, ${summary}` : summary}
			// A height rather than an aspect ratio: a console stacks these in rows of
			// a fixed size, and the trace stays a strip whatever the panel's width.
			// Without a height here the plot's `absolute inset-0` resolves to nothing
			// and the component collapses to its two text rows. A caller sizing the
			// strip itself overrides this through `className`.
			className={cn("flex h-24 w-full flex-col gap-1", stale === true && "opacity-45", className)}
			data-slot="telemetry-chart"
			data-stale={stale === true ? "" : undefined}
			role="img"
		>
			<div className="flex items-baseline gap-2">
				{name === undefined ? null : (
					<span
						className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground uppercase"
						data-slot="telemetry-chart-name"
					>
						{name}
					</span>
				)}
				{/* The headline, and the largest thing here because it is the one fact
				    someone crosses the room to collect. `tabular-nums` so the digits
				    hold their columns instead of shuffling on every frame. */}
				<span
					className="ml-auto font-mono text-xl leading-none tabular-nums"
					data-slot="telemetry-chart-value"
				>
					{latest === undefined
						? NO_READING
						: latest.value.toFixed(digitsFor(Math.abs(latest.value)))}
				</span>
				{unit === undefined ? null : (
					<span
						className="font-mono text-[10px] text-muted-foreground uppercase"
						data-slot="telemetry-chart-unit"
					>
						{unit}
					</span>
				)}
			</div>

			<div className="flex min-h-0 flex-1 gap-1.5">
				<div className="relative min-w-0 flex-1">
					<svg
						aria-hidden="true"
						className="absolute inset-0 h-full w-full"
						data-slot="telemetry-chart-plot"
						preserveAspectRatio="none"
						viewBox={`0 0 ${VIEW_WIDTH} ${VIEW_HEIGHT}`}
					>
						{/* Bands need a real axis. Over an empty feed the domain falls back to 0..1,
						    and a downward-open critical band — under-voltage, under-keel, the
						    commonest kind — filled the whole panel solid red while the label said
						    "no data". Absence of data must not raise an alarm. */}
						{(empty ? [] : (bands ?? []).slice(0, MAX_BANDS)).map((band) => {
							const top = toY(Number.isFinite(band.to) ? (band.to as number) : scale.high, scale);
							const bottom = toY(
								Number.isFinite(band.from) ? (band.from as number) : scale.low,
								scale,
							);
							return (
								<rect
									className={BAND_TONE[band.severity]}
									data-slot="telemetry-chart-band"
									height={Math.max(0, bottom - top)}
									key={`${band.severity}-${band.from ?? "min"}-${band.to ?? "max"}`}
									width={VIEW_WIDTH}
									x={0}
									y={top}
								/>
							);
						})}

						{path === "" ? null : (
							<path
								className="fill-none stroke-foreground"
								d={path}
								data-slot="telemetry-chart-line"
								strokeLinecap="round"
								strokeLinejoin="round"
								strokeWidth={1.5}
								// The viewBox stretches to the panel, so without this the stroke
								// would stretch with it and read thicker on a wide panel.
								vectorEffect="non-scaling-stroke"
							/>
						)}
					</svg>

					{/* A blank rectangle is indistinguishable from a panel that failed to
					    render, and an operator who reads it that way goes hunting a console
					    fault instead of a silent vehicle. Say which one it is. */}
					{empty ? (
						<span
							className="absolute inset-0 flex items-center justify-center font-mono text-[10px] text-muted-foreground"
							data-slot="telemetry-chart-empty"
						>
							NO DATA
						</span>
					) : null}
				</div>

				{/* High above, low below, so each bound sits where the value it names
				    would sit. Worth the room here because the domain auto-fits and now
				    absorbs band edges too, so the trace's vertical extent is not
				    something a reader could work out from the props they passed in. */}
				<div
					className="flex shrink-0 flex-col justify-between text-right font-mono text-[9px] text-muted-foreground tabular-nums"
					data-slot="telemetry-chart-axis"
				>
					{/* Over an empty feed the domain is a 0..1 fallback rather than a
					    measurement, and printing it would state a scale nothing earned. */}
					<span data-slot="telemetry-chart-axis-high">
						{empty ? NO_READING : scale.high.toFixed(boundDigits)}
					</span>
					<span data-slot="telemetry-chart-axis-low">
						{empty ? NO_READING : scale.low.toFixed(boundDigits)}
					</span>
				</div>
			</div>
		</div>
	);
}

//#endregion

export { TelemetryChart };
