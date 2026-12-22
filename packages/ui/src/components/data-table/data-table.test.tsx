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

import axe from "axe-core";
import * as React from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../dialog/dialog";
import { useControllable } from "./use-controllable";
import { type DataTableColumn, DataTable } from "./index";

interface Entry {
	id: string;
	name: string;
	count: number;
}

const ENTRIES: readonly Entry[] = [
	{ count: 3, id: "a", name: "Charlie" },
	{ count: 1, id: "b", name: "Alpha" },
	{ count: 2, id: "c", name: "Bravo" },
];

const COLUMNS: readonly DataTableColumn<Entry>[] = [
	{ accessorKey: "name", header: "Name" },
	{ accessorKey: "count", header: "Count", meta: { align: "end" } },
	{ accessorKey: "id", enableSorting: false, header: "Id" },
];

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

function click(target: Element): void {
	React.act(() => {
		target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
	});
}

function press(target: Element, key: string): void {
	React.act(() => {
		target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key }));
	});
}

function focus(target: HTMLElement): void {
	React.act(() => target.focus());
}

function must<T extends Element>(element: T | null | undefined, what: string): T {
	if (element === null || element === undefined) throw new Error(`missing ${what}`);
	return element;
}

function bodyRows(host: HTMLElement): HTMLElement[] {
	return [...host.querySelectorAll<HTMLElement>("tr[data-row-index]")];
}

function names(host: HTMLElement): string[] {
	return bodyRows(host).map((row) => row.querySelectorAll("td")[0]?.textContent ?? "");
}

function headerButton(host: HTMLElement, name: string): HTMLButtonElement {
	const found = [...host.querySelectorAll<HTMLButtonElement>("th button")].find(
		(b) => b.textContent === name,
	);
	return must(found, `header button ${name}`);
}

function table(overrides: Partial<React.ComponentProps<typeof DataTable<Entry>>> = {}) {
	return (
		<DataTable<Entry>
			columns={COLUMNS}
			data={ENTRIES}
			getRowId={(row) => row.id}
			label="Entries"
			{...overrides}
		/>
	);
}

describe("DataTable semantics", () => {
	it("renders a named table with column headers and one row per entry", () => {
		const host = render(table());

		expect(host.querySelector("table")?.getAttribute("aria-label")).toBe("Entries");
		expect(host.querySelectorAll("th[scope='col']")).toHaveLength(3);
		expect(names(host)).toEqual(["Charlie", "Alpha", "Bravo"]);
	});

	it("keeps absolutely positioned cell content inside the scroll area", () => {
		const host = render(table({ scrollClassName: "max-h-96" }));
		const scroll = must(
			host.querySelector<HTMLElement>("[data-slot='data-table-scroll']"),
			"scroll area",
		);

		// A positioned scroll area is the containing block for sr-only live
		// regions in cells; otherwise they widen the page on narrow screens.
		expect(scroll.className.split(" ")).toEqual(
			expect.arrayContaining(["relative", "overflow-auto", "max-h-96"]),
		);
	});

	it("aligns numeric columns through column meta", () => {
		const host = render(table());

		expect(host.querySelectorAll("td")[1]?.className).toContain("text-right");
	});

	it("renders a rowHeader column as row headers", () => {
		const host = render(
			table({
				columns: [
					{ accessorKey: "id", header: "Id", meta: { rowHeader: true } },
					...COLUMNS.slice(0, 2),
				],
			}),
		);

		expect(host.querySelectorAll("tbody th[scope='row']")).toHaveLength(3);
		expect(host.querySelector("tbody th[scope='row']")?.textContent).toBe("a");
	});

	it("shows the empty state, default and custom", () => {
		const host = render(table({ data: [] }));
		expect(host.querySelector("[data-slot='data-table-empty']")?.textContent).toBe("No results");

		const custom = render(table({ data: [], emptyState: <p>Nothing logged</p> }));
		expect(custom.textContent).toContain("Nothing logged");
	});

	it("shows skeleton rows and marks the table busy while loading", () => {
		const host = render(table({ data: [], loading: true, loadingRows: 4 }));

		expect(host.querySelectorAll("[data-slot='data-table-skeleton']")).toHaveLength(4);
		expect(host.querySelector("table")?.getAttribute("aria-busy")).toBe("true");
		expect(host.querySelector("[data-slot='data-table-empty']")).toBeNull();
	});

	it("keeps existing rows visible during a refresh", () => {
		const host = render(table({ loading: true }));

		expect(names(host)).toHaveLength(3);
		expect(host.querySelector("[data-slot='data-table-skeleton']")).toBeNull();
		expect(host.querySelector("table")?.getAttribute("aria-busy")).toBe("true");
	});

	it("renders the toolbar and footer slots", () => {
		const host = render(
			table({ footer: <span>3 loaded</span>, toolbar: <input aria-label="Filter" /> }),
		);

		expect(host.querySelector("[data-slot='data-table-toolbar'] input")).not.toBeNull();
		expect(host.querySelector("[data-slot='data-table-footer']")?.textContent).toBe("3 loaded");
	});
});

describe("DataTable sorting", () => {
	it("cycles ascending, descending, none and reports aria-sort", () => {
		const host = render(table());
		const th = must(headerButton(host, "Name").closest("th"), "th");

		expect(th.getAttribute("aria-sort")).toBe("none");

		click(headerButton(host, "Name"));
		expect(th.getAttribute("aria-sort")).toBe("ascending");
		expect(names(host)).toEqual(["Alpha", "Bravo", "Charlie"]);

		click(headerButton(host, "Name"));
		expect(th.getAttribute("aria-sort")).toBe("descending");
		expect(names(host)).toEqual(["Charlie", "Bravo", "Alpha"]);

		click(headerButton(host, "Name"));
		expect(th.getAttribute("aria-sort")).toBe("none");
		expect(names(host)).toEqual(["Charlie", "Alpha", "Bravo"]);
	});

	it("does not make unsortable columns buttons or give them aria-sort", () => {
		const host = render(table());
		const idHead = [...host.querySelectorAll("th")].find((th) => th.textContent === "Id");

		expect(idHead?.hasAttribute("aria-sort")).toBe(false);
		expect(idHead?.querySelector("button")).toBeNull();
	});

	it("sorts numerically and supports a controlled sorting state", () => {
		const onSortingChange = vi.fn();
		const host = render(table({ onSortingChange, sorting: [{ desc: true, id: "count" }] }));

		expect(names(host)).toEqual(["Charlie", "Bravo", "Alpha"]);
		click(headerButton(host, "Count"));
		expect(onSortingChange).toHaveBeenCalledWith([{ desc: false, id: "count" }]);
		// controlled: the host did not accept the change, so the order is unchanged
		expect(names(host)).toEqual(["Charlie", "Bravo", "Alpha"]);
	});

	it("only reports intent when sorting is manual", () => {
		const onSortingChange = vi.fn();
		const host = render(table({ manualSorting: true, onSortingChange }));

		click(headerButton(host, "Name"));
		expect(onSortingChange).toHaveBeenCalledTimes(1);
		expect(names(host)).toEqual(["Charlie", "Alpha", "Bravo"]);
	});
});

describe("DataTable column visibility and density", () => {
	it("hides a column from the menu and closes the menu on Escape, restoring focus", async () => {
		const host = render(table());
		const trigger = must(
			host.querySelector<HTMLButtonElement>("[data-slot='data-table-columns'] button"),
			"menu",
		);

		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		click(trigger);
		expect(trigger.getAttribute("aria-expanded")).toBe("true");

		const boxes = document.querySelectorAll<HTMLInputElement>(
			"[role='dialog'] input[type='checkbox']",
		);
		expect(boxes).toHaveLength(3);
		click(must(boxes[1], "count checkbox"));

		expect(host.querySelectorAll("th")).toHaveLength(2);
		expect(trigger.textContent).toContain("1 hidden");

		press(document.body, "Escape");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		// Radix returns focus to the trigger on the next task.
		await React.act(async () => {
			await new Promise((done) => setTimeout(done, 0));
		});
		expect(document.activeElement).toBe(trigger);
	});

	it("never lets the last visible column be hidden", () => {
		const host = render(table({ columnVisibility: { count: false, id: false } }));
		click(must(host.querySelector("[data-slot='data-table-columns'] button"), "menu"));

		const boxes = document.querySelectorAll<HTMLInputElement>(
			"[role='dialog'] input[type='checkbox']",
		);
		const name = [...boxes].find((box) => box.checked);
		expect(name?.disabled).toBe(true);
	});

	it("is controllable so a host can persist visibility", () => {
		const onColumnVisibilityChange = vi.fn();
		const host = render(table({ columnVisibility: {}, onColumnVisibilityChange }));
		click(must(host.querySelector("[data-slot='data-table-columns'] button"), "menu"));
		click(must(document.querySelectorAll("[role='dialog'] input")[0], "checkbox"));

		expect(onColumnVisibilityChange).toHaveBeenCalledWith({ name: false });
	});

	it("toggles density with aria-pressed and reports it", () => {
		const onDensityChange = vi.fn();
		const host = render(table({ onDensityChange }));
		const root = must(host.querySelector("[data-slot='data-table']"), "root");
		const compact = must(
			[...host.querySelectorAll("[data-slot='data-table-density'] button")].find((b) =>
				b.textContent?.includes("Compact"),
			),
			"compact",
		);

		expect(root.getAttribute("data-density")).toBe("comfortable");
		expect(compact.getAttribute("aria-pressed")).toBe("false");
		click(compact);
		expect(root.getAttribute("data-density")).toBe("compact");
		expect(compact.getAttribute("aria-pressed")).toBe("true");
		expect(onDensityChange).toHaveBeenCalledWith("compact");
	});

	it("can hide the built-in controls", () => {
		const host = render(table({ showColumnMenu: false, showDensityToggle: false }));

		expect(host.querySelector("[data-slot='data-table-columns']")).toBeNull();
		expect(host.querySelector("[data-slot='data-table-density']")).toBeNull();
	});
});

describe("DataTable expandable rows", () => {
	const detail = (row: Entry) => <p>detail for {row.name}</p>;

	it("expands from the toggle button and links it to the detail row", () => {
		const host = render(table({ renderDetail: detail }));
		const toggle = must(
			host.querySelector<HTMLButtonElement>("tr[data-row-index] button"),
			"toggle",
		);

		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		click(toggle);

		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		const region = must(host.querySelector("[data-slot='data-table-detail']"), "detail");
		expect(region.id).toBe(toggle.getAttribute("aria-controls"));
		expect(region.textContent).toContain("detail for Charlie");

		click(toggle);
		expect(host.querySelector("[data-slot='data-table-detail']")).toBeNull();
	});

	it("expands and collapses with Enter, Space and the arrow keys when the row has focus", () => {
		const host = render(table({ renderDetail: detail }));
		const first = must(bodyRows(host)[0], "row");

		focus(first);
		press(first, "Enter");
		expect(host.querySelector("[data-slot='data-table-detail']")).not.toBeNull();
		press(first, "Enter");
		expect(host.querySelector("[data-slot='data-table-detail']")).toBeNull();

		press(first, " ");
		expect(host.querySelector("[data-slot='data-table-detail']")).not.toBeNull();
		press(first, "ArrowLeft");
		expect(host.querySelector("[data-slot='data-table-detail']")).toBeNull();
		press(first, "ArrowRight");
		expect(host.querySelector("[data-slot='data-table-detail']")).not.toBeNull();
	});

	it("is controllable so a host can persist expansion", () => {
		const onExpandedChange = vi.fn();
		const host = render(table({ expanded: { b: true }, onExpandedChange, renderDetail: detail }));

		expect(host.querySelector("[data-slot='data-table-detail']")?.textContent).toContain("Alpha");
		click(must(host.querySelector("tr[data-row-index] button"), "toggle"));
		expect(onExpandedChange).toHaveBeenCalledWith({ a: true, b: true });
	});

	it("adds no expand column when there is no detail renderer", () => {
		const host = render(table());

		expect(host.querySelector("tr[data-row-index] button")).toBeNull();
	});

	it("calls onRowActivate for Enter on a non-expandable row", () => {
		const onRowActivate = vi.fn();
		const host = render(table({ onRowActivate }));
		const first = must(bodyRows(host)[0], "row");

		press(first, "Enter");
		expect(onRowActivate).toHaveBeenCalledWith(ENTRIES[0]);
	});
});

describe("DataTable keyboard navigation", () => {
	it("keeps exactly one row in the tab order", () => {
		const host = render(table());
		const tabIndexes = bodyRows(host).map((row) => row.tabIndex);

		expect(tabIndexes).toEqual([0, -1, -1]);
	});

	it("moves focus with arrows, j/k, Home and End and rolls the tab stop along", () => {
		const host = render(table());
		const rows = bodyRows(host);
		const [r0, r1, r2] = [must(rows[0], "r0"), must(rows[1], "r1"), must(rows[2], "r2")];

		focus(r0);
		press(r0, "ArrowDown");
		expect(document.activeElement).toBe(r1);
		expect(r1.tabIndex).toBe(0);
		expect(r0.tabIndex).toBe(-1);

		press(r1, "j");
		expect(document.activeElement).toBe(r2);
		press(r2, "j");
		expect(document.activeElement).toBe(r2);

		press(r2, "k");
		expect(document.activeElement).toBe(r1);
		press(r1, "ArrowUp");
		expect(document.activeElement).toBe(r0);

		press(r0, "End");
		expect(document.activeElement).toBe(r2);
		press(r2, "Home");
		expect(document.activeElement).toBe(r0);
	});

	it("ignores row shortcuts while focus is on a control inside the row", () => {
		const host = render(table({ renderDetail: () => <p>d</p> }));
		const toggle = must(
			host.querySelector<HTMLButtonElement>("tr[data-row-index] button"),
			"toggle",
		);

		focus(toggle);
		press(toggle, "j");
		expect(document.activeElement).toBe(toggle);
	});

	it("does not capture shortcuts with modifier keys", () => {
		const host = render(table());
		const r0 = must(bodyRows(host)[0], "r0");

		focus(r0);
		React.act(() => {
			r0.dispatchEvent(
				new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ctrlKey: true, key: "j" }),
			);
		});
		expect(document.activeElement).toBe(r0);
	});
});

describe("DataTable in-row controls", () => {
	const withButtons: readonly DataTableColumn<Entry>[] = [
		...COLUMNS,
		{
			cell: ({ row }) => <button type="button">act {row.original.id}</button>,
			enableSorting: false,
			header: "Act",
			id: "act",
		},
	];

	it("keeps only the active row's controls in the tab order", () => {
		const host = render(table({ columns: withButtons }));
		const buttons = [...host.querySelectorAll<HTMLButtonElement>("td button")];

		expect(buttons.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
		focus(must(bodyRows(host)[2], "row"));
		expect(buttons.map((b) => b.tabIndex)).toEqual([-1, -1, 0]);
	});
});

describe("DataTable row selection", () => {
	it("adds labelled checkboxes and a select-all with a mixed state", () => {
		const onRowSelectionChange = vi.fn();
		const host = render(table({ enableRowSelection: true, onRowSelectionChange }));
		const all = must(
			host.querySelector<HTMLInputElement>("input[aria-label='Select all rows']"),
			"all",
		);
		const one = must(
			host.querySelector<HTMLInputElement>("input[aria-label='Select row 1']"),
			"one",
		);

		click(one);
		expect(onRowSelectionChange).toHaveBeenLastCalledWith({ a: true });
		expect(one.checked).toBe(true);
		expect(all.indeterminate).toBe(true);
		expect(bodyRows(host)[0]?.getAttribute("data-state")).toBe("selected");

		click(all);
		expect(host.querySelectorAll("tr[data-state='selected']")).toHaveLength(3);
		expect(all.indeterminate).toBe(false);
	});
});

describe("DataTable accessibility audit", () => {
	it("has no axe violations with sorting, selection, expansion and an open detail", async () => {
		const host = render(
			table({
				enableRowSelection: true,
				expanded: { a: true },
				renderDetail: (row) => <p>detail for {row.name}</p>,
			}),
		);

		const results = await axe.run(host, {
			rules: { "color-contrast": { enabled: false }, region: { enabled: false } },
		});

		expect(results.violations.map((v) => `${v.id}: ${v.help}`)).toEqual([]);
	});
});

const PANEL_BOXES = "[role='group'] input[type='checkbox'], [role='dialog'] input[type='checkbox']";

/** A cell whose second button only mounts after the table rendered. */
function LateControlCell({ id }: Readonly<{ id: string }>) {
	const [shown, setShown] = React.useState(false);
	return (
		<span>
			<button data-testid={`reveal-${id}`} onClick={() => setShown(true)} type="button">
				reveal
			</button>
			{shown ? (
				<button data-late="true" type="button">
					late {id}
				</button>
			) : null}
		</span>
	);
}

/** The default table inside an open, controllable dialog. */
function TableInDialog() {
	const [open, setOpen] = React.useState(true);
	return (
		<Dialog onOpenChange={setOpen} open={open}>
			<DialogContent>
				<DialogTitle>Table</DialogTitle>
				<DialogDescription>Entries</DialogDescription>
				{table()}
			</DialogContent>
		</Dialog>
	);
}

describe("DataTable review fixes", () => {
	const withSlider: readonly DataTableColumn<Entry>[] = [
		...COLUMNS,
		{
			cell: ({ row }) => (
				<div aria-label={`level ${row.original.id}`} role="slider" tabIndex={0}>
					x
				</div>
			),
			enableSorting: false,
			header: "Level",
			id: "level",
		},
		{
			cell: ({ row }) => <button type="button">act {row.original.id}</button>,
			enableSorting: false,
			header: "Act",
			id: "act",
		},
	];

	function sliders(host: HTMLElement): HTMLElement[] {
		return [...host.querySelectorAll<HTMLElement>("[role='slider']")];
	}

	it("restores a custom control's original tabindex when its row becomes active again", () => {
		const host = render(table({ columns: withSlider }));
		const rows = bodyRows(host);

		expect(sliders(host).map((s) => s.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
		focus(must(rows[2], "row"));
		expect(sliders(host).map((s) => s.getAttribute("tabindex"))).toEqual(["-1", "-1", "0"]);
		focus(must(rows[0], "row"));
		expect(sliders(host).map((s) => s.getAttribute("tabindex"))).toEqual(["0", "-1", "-1"]);
	});

	it("restores an explicit tabindex on a native control rather than dropping it", () => {
		const columns: readonly DataTableColumn<Entry>[] = [
			...COLUMNS,
			{
				cell: () => (
					<button tabIndex={0} type="button">
						go
					</button>
				),
				header: "Go",
				id: "go",
			},
		];
		const host = render(table({ columns }));
		const buttons = [...host.querySelectorAll<HTMLButtonElement>("td button")];
		focus(must(bodyRows(host)[1], "row"));
		focus(must(bodyRows(host)[0], "row"));
		expect(buttons[0]?.getAttribute("tabindex")).toBe("0");
		expect(buttons[1]?.getAttribute("tabindex")).toBe("-1");
	});

	it("applies roving tabindex to rows that appear after the first render", () => {
		const first = render(table({ columns: withSlider }));
		const extra: Entry = { count: 9, id: "z", name: "Zulu" };
		React.act(() =>
			must(root, "root").render(table({ columns: withSlider, data: [...ENTRIES, extra] })),
		);
		expect(sliders(first).map((s) => s.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
		expect(
			[...first.querySelectorAll<HTMLButtonElement>("td button")].map((b) => b.tabIndex),
		).toEqual([0, -1, -1, -1]);

		// A new row inserted ahead of the active one pushes it out of the tab order.
		React.act(() =>
			must(root, "root").render(table({ columns: withSlider, data: [extra, ...ENTRIES] })),
		);
		expect(sliders(first).map((s) => s.getAttribute("tabindex"))).toEqual(["0", "-1", "-1", "-1"]);
	});

	it("applies roving tabindex to controls a cell mounts after the table rendered", async () => {
		const columns: readonly DataTableColumn<Entry>[] = [
			...COLUMNS,
			{ cell: ({ row }) => <LateControlCell id={row.original.id} />, header: "Late", id: "late" },
		];
		const host = render(table({ columns }));
		await React.act(async () => {
			for (const reveal of host.querySelectorAll("[data-testid^='reveal-']")) {
				reveal.dispatchEvent(new MouseEvent("click", { bubbles: true }));
			}
		});
		const late = [...host.querySelectorAll<HTMLButtonElement>("td button[data-late]")];
		expect(late.map((b) => b.tabIndex)).toEqual([0, -1, -1]);
	});

	it("does not stamp row positions that ignore header and detail rows", () => {
		const host = render(
			table({ expanded: { a: true }, renderDetail: (row) => <p>detail {row.name}</p> }),
		);
		expect(host.querySelectorAll("[aria-rowindex]")).toHaveLength(0);
	});

	it("still lets a column be hidden while a fixed column stays visible", () => {
		const columns: readonly DataTableColumn<Entry>[] = [
			{ accessorKey: "id", enableHiding: false, header: "Id" },
			{ accessorKey: "name", header: "Name" },
		];
		const host = render(table({ columns }));
		click(must(host.querySelector("[data-slot='data-table-columns'] button"), "menu"));
		const boxes = document.querySelectorAll<HTMLInputElement>(PANEL_BOXES);
		expect(boxes).toHaveLength(1);
		expect(boxes[0]?.disabled).toBe(false);
	});

	it("still protects the last data column when the fixed column is hidden", () => {
		const columns: readonly DataTableColumn<Entry>[] = [
			{ accessorKey: "name", header: "Name" },
			{ accessorKey: "id", enableHiding: false, header: "Id" },
		];
		const host = render(table({ columns, columnVisibility: { id: false } }));
		click(must(host.querySelector("[data-slot='data-table-columns'] button"), "menu"));
		const box = must(document.querySelector<HTMLInputElement>(PANEL_BOXES), "box");
		expect(box.disabled).toBe(true);
	});

	it("restores the mixed state when the parent rejects a select-all change", () => {
		const onRowSelectionChange = vi.fn();
		const host = render(
			table({ enableRowSelection: true, onRowSelectionChange, rowSelection: { a: true } }),
		);
		const all = must(
			host.querySelector<HTMLInputElement>("input[aria-label='Select all rows']"),
			"all",
		);
		expect(all.indeterminate).toBe(true);
		click(all);
		expect(onRowSelectionChange).toHaveBeenCalled();
		expect(all.indeterminate).toBe(true);
	});

	it("does not throw for a negative or non-finite loadingRows", () => {
		for (const loadingRows of [-3, Number.NaN, Number.POSITIVE_INFINITY, 2.7]) {
			const host = render(table({ data: [], loading: true, loadingRows }));
			expect(
				host.querySelectorAll("[data-slot='data-table-skeleton']").length,
			).toBeGreaterThanOrEqual(0);
			React.act(() => must(root, "root").unmount());
			container?.remove();
			root = null;
			container = null;
		}
	});

	it("does not accumulate a rejected controlled expansion into the next request", async () => {
		const onExpandedChange = vi.fn();
		const host = render(
			table({ expanded: {}, onExpandedChange, renderDetail: (row) => <p>{row.name}</p> }),
		);
		const toggles = host.querySelectorAll<HTMLButtonElement>("button[aria-label='Expand row']");
		click(must(toggles[0], "first"));
		// Two clicks are two tasks in a browser, so microtasks drain in between;
		// synchronous act() calls back to back would not model that.
		await Promise.resolve();
		click(must(toggles[1], "second"));
		expect(onExpandedChange).toHaveBeenNthCalledWith(1, { a: true });
		expect(onExpandedChange).toHaveBeenNthCalledWith(2, { b: true });
	});

	it("marks the Columns trigger as opening a dialog, not a menu", () => {
		const host = render(table());
		const trigger = must(host.querySelector("[data-slot='data-table-columns'] button"), "menu");
		expect(trigger.getAttribute("aria-haspopup")).not.toBe("true");
		expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
	});

	it("closes only Columns on Escape when it is inside a dialog, then the dialog on the next", () => {
		render(<TableInDialog />);
		const trigger = must(
			document.querySelector<HTMLButtonElement>("[data-slot='data-table-columns'] button"),
			"menu",
		);
		click(trigger);
		expect(trigger.getAttribute("aria-expanded")).toBe("true");

		press(document.activeElement ?? document.body, "Escape");
		expect(trigger.getAttribute("aria-expanded")).toBe("false");
		expect(document.querySelector("[role='dialog'][data-slot='dialog-content']")).not.toBeNull();

		press(document.activeElement ?? document.body, "Escape");
		expect(document.querySelector("[data-slot='dialog-content']")).toBeNull();
	});
});

/** Exposes `useControllable`'s setter through `probe` so a test can issue updates. */
function Probe({
	controlled,
	onChange,
	probe,
}: Readonly<{
	controlled: Record<string, boolean> | undefined;
	onChange: (next: Record<string, boolean>) => void;
	probe: React.MutableRefObject<
		((u: (p: Record<string, boolean>) => Record<string, boolean>) => void) | null
	>;
}>) {
	const [, set] = useControllable<Record<string, boolean>>(controlled, {}, onChange);
	probe.current = set;
	return null;
}

/** Suspends on `gate` until it settles; renders nothing once it is null. */
function Suspender({ gate }: Readonly<{ gate: Promise<void> | null }>) {
	if (gate !== null) throw gate;
	return null;
}

// The `App` and `Parent` fixtures below stay inside their tests because they
// capture that test's spies and recorders. Each is defined once per test run,
// not once per render, so its identity is stable for the life of the test.
describe("useControllable", () => {
	it("does not let a render that never committed change what updates resolve against", () => {
		const onChange = vi.fn();
		const probe: React.MutableRefObject<
			((u: (p: Record<string, boolean>) => Record<string, boolean>) => void) | null
		> = { current: null };
		const committed = { a: true };
		const control = { value: committed as Record<string, boolean> | undefined };
		// biome-ignore lint/correctness/noComponentHookFactories: captures this test's onChange spy and probe; defined once per test, not per render
		function App({
			gate,
			value,
		}: Readonly<{ gate: Promise<void> | null; value: Record<string, boolean> }>) {
			return (
				<React.Suspense fallback={null}>
					<Probe controlled={value} onChange={onChange} probe={probe} />
					<Suspender gate={gate} />
				</React.Suspense>
			);
		}
		render(<App gate={null} value={committed} />);

		const gate = new Promise<void>(() => undefined);
		React.act(() => {
			React.startTransition(() =>
				must(root, "root").render(<App gate={gate} value={{ b: true }} />),
			);
		});
		control.value = undefined;
		React.act(() => probe.current?.((previous) => ({ ...previous, c: true })));
		expect(onChange).toHaveBeenLastCalledWith({ a: true, c: true });
	});

	it("accumulates functional updates issued in one event while controlled", () => {
		const probe: React.MutableRefObject<
			((u: (p: Record<string, boolean>) => Record<string, boolean>) => void) | null
		> = { current: null };
		const seen: Record<string, boolean>[] = [];
		// biome-ignore lint/correctness/noComponentHookFactories: records into this test's `seen` list; defined once per test, not per render
		function Parent() {
			const [value, setValue] = React.useState<Record<string, boolean>>({});
			seen.push(value);
			return <Probe controlled={value} onChange={setValue} probe={probe} />;
		}
		render(<Parent />);
		React.act(() => {
			probe.current?.((previous) => ({ ...previous, a: true }));
			probe.current?.((previous) => ({ ...previous, b: true }));
		});
		expect(seen.at(-1)).toEqual({ a: true, b: true });
	});

	it("builds on a value the parent committed and normalized within the same event", () => {
		const probe: React.MutableRefObject<
			((u: (p: Record<string, boolean>) => Record<string, boolean>) => void) | null
		> = { current: null };
		const requested: Record<string, boolean>[] = [];
		// biome-ignore lint/correctness/noComponentHookFactories: records into this test's `requested` list; defined once per test, not per render
		function Parent() {
			const [value, setValue] = React.useState<Record<string, boolean>>({});
			return (
				<Probe
					controlled={value}
					onChange={(next) => {
						requested.push(next);
						flushSync(() => setValue({ ...next, norm: true }));
					}}
					probe={probe}
				/>
			);
		}
		render(<Parent />);
		React.act(() => {
			probe.current?.((previous) => ({ ...previous, a: true }));
			probe.current?.((previous) => ({ ...previous, b: true }));
		});
		// The second request must build on what the parent committed, not on the raw first request.
		expect(requested).toEqual([{ a: true }, { a: true, norm: true, b: true }]);
	});

	it("starts each event from the committed value after the parent rejected the last one", async () => {
		const onChange = vi.fn();
		const probe: React.MutableRefObject<
			((u: (p: Record<string, boolean>) => Record<string, boolean>) => void) | null
		> = { current: null };
		render(<Probe controlled={{}} onChange={onChange} probe={probe} />);
		React.act(() => probe.current?.((previous) => ({ ...previous, a: true })));
		// Separate user events are separate tasks, so microtasks drain between them.
		await Promise.resolve();
		React.act(() => probe.current?.((previous) => ({ ...previous, b: true })));
		expect(onChange).toHaveBeenNthCalledWith(1, { a: true });
		expect(onChange).toHaveBeenNthCalledWith(2, { b: true });
	});
});

describe("DataTable round-two review fixes", () => {
	it("keeps a nested table's keystrokes from driving the outer table", () => {
		const host = render(
			table({
				expanded: { a: true },
				renderDetail: () => (
					<DataTable<Entry>
						columns={COLUMNS}
						data={ENTRIES}
						getRowId={(row) => row.id}
						label="Inner"
					/>
				),
			}),
		);
		const inner = must(host.querySelector<HTMLElement>("table[aria-label='Inner']"), "inner");
		const innerRows = [...inner.querySelectorAll<HTMLElement>("tr[data-row-index]")];
		const first = must(innerRows[0], "inner row");
		focus(first);
		press(first, "ArrowDown");
		expect(document.activeElement).toBe(innerRows[1]);
	});

	it("does not swallow Space or Enter on a row that has no action", () => {
		const host = render(table());
		const row = must(bodyRows(host)[0], "row");
		focus(row);
		const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: " " });
		React.act(() => {
			row.dispatchEvent(event);
		});
		expect(event.defaultPrevented).toBe(false);
	});

	it("toggles selection with Space on a focused row when selection is enabled", () => {
		const onRowSelectionChange = vi.fn();
		const host = render(table({ enableRowSelection: true, onRowSelectionChange }));
		const row = must(bodyRows(host)[0], "row");
		focus(row);
		press(row, " ");
		expect(onRowSelectionChange).toHaveBeenLastCalledWith({ a: true });
	});

	it("omits the Columns menu when no column can be hidden", () => {
		const fixed = COLUMNS.map((column) => ({ ...column, enableHiding: false }));
		const host = render(table({ columns: fixed }));
		expect(host.textContent).not.toContain("Columns");
	});

	it("does not let a stale active index resurface when data shrinks and regrows", () => {
		const host = render(table());
		const r0 = must(bodyRows(host)[0], "r0");
		focus(r0);
		press(r0, "End");
		expect(bodyRows(host)[2]?.tabIndex).toBe(0);
		React.act(() => must(root, "root").render(table({ data: ENTRIES.slice(0, 1) })));
		expect(bodyRows(host)[0]?.tabIndex).toBe(0);
		React.act(() => must(root, "root").render(table()));
		expect(bodyRows(host).map((row) => row.tabIndex)).toEqual([0, -1, -1]);
	});
});

describe("DataTable nested roving tabindex", () => {
	it("leaves a nested table's own tab stop alone", () => {
		const host = render(
			table({
				expanded: { a: true },
				renderDetail: () => (
					<DataTable<Entry>
						columns={COLUMNS}
						data={ENTRIES}
						getRowId={(row) => row.id}
						label="Inner"
					/>
				),
			}),
		);
		const inner = must(host.querySelector<HTMLElement>("table[aria-label='Inner']"), "inner");
		const tabs = [...inner.querySelectorAll<HTMLElement>("tr[data-row-index]")].map(
			(row) => row.tabIndex,
		);
		expect(tabs).toEqual([0, -1, -1]);
	});
});
