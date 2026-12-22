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

import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import type { DayButtonProps } from "react-day-picker";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

import { Calendar } from "./calendar";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(() => {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	if (root !== null) {
		const current = root;
		React.act(() => current.unmount());
	}
	container?.remove();
	root = null;
	container = null;
});

function render(element: React.ReactElement): HTMLElement {
	container = document.createElement("div");
	document.body.append(container);
	const created = createRoot(container);
	root = created;
	React.act(() => created.render(element));
	return container;
}

function rerender(element: React.ReactElement): void {
	const current = root;
	if (current === null) throw new Error("render() first");
	React.act(() => current.render(element));
}

function must<T>(value: T | null | undefined, what: string): T {
	if (value === null || value === undefined) throw new Error(`missing ${what}`);
	return value;
}

/** A caller-supplied day button, to check that `components` still overrides the built-in slots. */
function MarkedDayButton({ day, modifiers: _modifiers, ...rest }: Readonly<DayButtonProps>) {
	return <button data-marked={day.date.getDate()} type="button" {...rest} />;
}

const MARCH_2026 = new Date(2026, 2, 1);
const MARCH_15 = new Date(2026, 2, 15);

const dayButton = (host: HTMLElement, date: Date, locale?: string): HTMLButtonElement =>
	must(
		host.querySelector<HTMLButtonElement>(`button[data-day="${date.toLocaleDateString(locale)}"]`),
		`day button for ${date.toDateString()}`,
	);

describe("Calendar slots keep their identity across renders", () => {
	it("keeps the root element mounted when the calendar re-renders", () => {
		const host = render(<Calendar mode="single" month={MARCH_2026} />);
		const before = must(host.querySelector('[data-slot="calendar"]'), "calendar root");

		rerender(<Calendar className="mt-2" mode="single" month={MARCH_2026} />);

		expect(host.querySelector('[data-slot="calendar"]')).toBe(before);
		expect(before.isConnected).toBe(true);
	});

	it("keeps day buttons mounted when the calendar re-renders", () => {
		const host = render(<Calendar mode="single" month={MARCH_2026} />);
		const before = dayButton(host, MARCH_15);

		rerender(<Calendar className="mt-2" mode="single" month={MARCH_2026} />);

		expect(dayButton(host, MARCH_15)).toBe(before);
		expect(before.isConnected).toBe(true);
	});

	it("keeps chevrons and week numbers mounted when the calendar re-renders", () => {
		const host = render(<Calendar mode="single" month={MARCH_2026} showWeekNumber />);
		const chevron = must(host.querySelector("button svg"), "navigation chevron");
		const weekCell = must(host.querySelector("td > div"), "week number cell");

		rerender(<Calendar className="mt-2" mode="single" month={MARCH_2026} showWeekNumber />);

		expect(chevron.isConnected).toBe(true);
		expect(weekCell.isConnected).toBe(true);
	});
});

describe("Calendar slots", () => {
	it("formats data-day with the calendar's locale", () => {
		const host = render(<Calendar locale={{ code: "de-DE" }} mode="single" month={MARCH_2026} />);

		expect(dayButton(host, MARCH_15, "de-DE").getAttribute("data-day")).toBe(
			MARCH_15.toLocaleDateString("de-DE"),
		);
	});

	it("formats data-day with the runtime's locale when none is given", () => {
		const host = render(<Calendar mode="single" month={MARCH_2026} />);

		expect(dayButton(host, MARCH_15).getAttribute("data-day")).toBe(
			MARCH_15.toLocaleDateString(undefined),
		);
	});

	it("renders week numbers in a centred cell without leaking the week object", () => {
		const host = render(<Calendar mode="single" month={MARCH_2026} showWeekNumber />);
		const cells = [...host.querySelectorAll("td")].filter(
			(cell) => cell.firstElementChild?.tagName === "DIV",
		);

		expect(cells.length).toBeGreaterThan(0);
		for (const cell of cells) {
			expect(cell.hasAttribute("week")).toBe(false);
			expect(cell.textContent).toMatch(/^\d+$/);
		}
	});

	it("draws chevrons for month navigation", () => {
		const host = render(<Calendar mode="single" month={MARCH_2026} />);

		expect(host.querySelectorAll("button svg").length).toBeGreaterThanOrEqual(2);
	});

	it("lets a caller's components override the built-in slots", () => {
		const host = render(
			<Calendar components={{ DayButton: MarkedDayButton }} mode="single" month={MARCH_2026} />,
		);

		expect(host.querySelector('button[data-marked="15"]')).not.toBeNull();
		expect(host.querySelector("button[data-day]")).toBeNull();
	});
});
