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
 * @fileoverview DataTable — an accessible, headless-driven data grid for
 * dense operational lists, built on `@tanstack/react-table` and the themed
 * `Table` chrome.
 *
 * Features: sortable headers (`aria-sort`), column-visibility menu, density
 * toggle, sticky header, expandable rows with a render-prop detail panel,
 * optional row selection, keyboard row navigation (arrows / `j` `k` / Home /
 * End, Enter or Space to expand), loading skeleton rows, empty-state and
 * toolbar slots. Sorting, column visibility, expansion, selection and density
 * are each controllable so a host can persist them.
 *
 * Sorting acts on the rows handed in. Pass `manualSorting` when the host sorts
 * elsewhere (for example on a server) so the table only reports the intent.
 *
 * @module @resq-systems/ui/components/data-table/data-table
 */

"use client";

import { CaretDownIcon, CaretRightIcon, CaretUpDownIcon, CaretUpIcon } from "@phosphor-icons/react";
import {
	type Cell,
	type ColumnDef,
	flexRender,
	getCoreRowModel,
	getSortedRowModel,
	type Header,
	type Row,
	type SortingState,
	useReactTable,
} from "@tanstack/react-table";
import * as React from "react";

import { cn } from "../../lib/utils.js";
import { Skeleton } from "../skeleton/index.js";
import { TableCell, TableHead } from "../table/index.js";
import {
	type DataTableColumn,
	type DataTableDensity,
	type DataTableFlags,
	readColumnMeta,
	resolveUpdater,
} from "./data-table-types.js";
import { ColumnMenu, DensityToggle } from "./data-table-toolbar.js";
import { useControllable } from "./use-controllable.js";

const SELECT_ID = "__select";
const EXPAND_ID = "__expand";
const NO_FLAGS: DataTableFlags = {};
const NO_SORTING: SortingState = [];

/**
 * Props for {@link DataTable}.
 *
 * Sorting, column visibility, density, expansion and row selection are each
 * controlled when you pass the value (`sorting`, `columnVisibility`, ...) and
 * uncontrolled otherwise. When controlled, each `on*Change` receives the next
 * value, resolved against the value you last passed in:
 * - changes requested within one event build on each other;
 * - if you do not pass a requested value back (you rejected it), the next event
 *   starts again from your value;
 * - if you commit asynchronously (URL state, a transition, a debounce), a change
 *   requested before that commit also starts from your last committed value, so
 *   the earlier request is superseded. Commit synchronously, or merge requests
 *   yourself, if every intermediate change must survive.
 */
interface DataTableProps<TData> {
	/** Accessible name of the table (rendered as `aria-label`). */
	label: string;
	/** Rows to show. The array is never mutated. */
	data: readonly TData[];
	/** TanStack Table v8 column definitions. Use `meta` for alignment and labels. */
	columns: readonly DataTableColumn<TData>[];
	/** Stable id for a row; defaults to its index. Needed to persist expansion/selection. */
	getRowId?: (row: TData, index: number) => string;
	className?: string;
	/**
	 * Classes for the scroll area, e.g. `max-h-96`. The sticky header engages once
	 * the scroll area has a bounded height (this, or a height-constrained parent).
	 */
	scrollClassName?: string;
	/** Keep the header visible while the body scrolls. Default `true`. */
	stickyHeader?: boolean;

	/** Sorting (controlled). */
	sorting?: SortingState;
	defaultSorting?: SortingState;
	onSortingChange?: (next: SortingState) => void;
	/** Report sorting intent only; the host sorts `data`. */
	manualSorting?: boolean;

	/** Column visibility keyed by column id; absent = visible (controlled). */
	columnVisibility?: DataTableFlags;
	onColumnVisibilityChange?: (next: DataTableFlags) => void;
	/** Show the "Columns" menu. Default `true`. */
	showColumnMenu?: boolean;

	/** Row density (controlled). */
	density?: DataTableDensity;
	defaultDensity?: DataTableDensity;
	onDensityChange?: (next: DataTableDensity) => void;
	/** Show the density toggle. Default `true`. */
	showDensityToggle?: boolean;

	/** Render a detail panel for a row; its presence makes rows expandable. */
	renderDetail?: (row: TData) => React.ReactNode;
	/** Expanded row ids (controlled). */
	expanded?: DataTableFlags;
	onExpandedChange?: (next: DataTableFlags) => void;

	/** Add a leading checkbox column. */
	enableRowSelection?: boolean;
	rowSelection?: DataTableFlags;
	onRowSelectionChange?: (next: DataTableFlags) => void;

	/** Enter on a row (when it is not expandable) calls this. */
	onRowActivate?: (row: TData) => void;
	/** Extra classes for one row, e.g. to flag a state. */
	rowClassName?: (row: TData) => string | undefined;

	/** Show skeleton rows while there is nothing to display yet. */
	loading?: boolean;
	loadingRows?: number;
	/** Shown in place of rows when `data` is empty and not loading. */
	emptyState?: React.ReactNode;

	/** Left side of the toolbar (filters, search, export). */
	toolbar?: React.ReactNode;
	/** Right side of the toolbar, before the built-in controls. */
	toolbarEnd?: React.ReactNode;
	/** Rendered under the scroll area (pagination, counts, caveats). */
	footer?: React.ReactNode;
}

function alignClass(align: "start" | "center" | "end" | undefined): string {
	if (align === "end") return "text-right";
	if (align === "center") return "text-center";
	return "text-left";
}

function SortGlyph({ direction }: Readonly<{ direction: false | "asc" | "desc" }>) {
	const Glyph =
		direction === "asc" ? CaretUpIcon : direction === "desc" ? CaretDownIcon : CaretUpDownIcon;
	return <Glyph aria-hidden="true" className={cn("size-3", direction === false && "opacity-40")} />;
}

function HeaderCell<TData>({ header }: Readonly<{ header: Header<TData, unknown> }>) {
	const { column } = header;
	const meta = readColumnMeta(column.columnDef.meta);
	const canSort = column.getCanSort();
	const sorted = column.getIsSorted();
	const content = header.isPlaceholder
		? null
		: flexRender(column.columnDef.header, header.getContext());
	const ariaSort = canSort
		? sorted === "asc"
			? "ascending"
			: sorted === "desc"
				? "descending"
				: "none"
		: undefined;

	return (
		<TableHead
			aria-sort={ariaSort}
			className={cn(alignClass(meta.align), meta.headerClassName)}
			colSpan={header.colSpan}
			scope="col"
		>
			{canSort ? (
				<button
					className={cn(
						"hover:text-foreground focus-visible:ring-ring/50 -mx-1 inline-flex items-center gap-1 rounded-sm px-1 uppercase tracking-[0.18em] outline-none focus-visible:ring-[3px] pointer-coarse:min-h-11",
						meta.align === "end" && "flex-row-reverse",
						sorted !== false && "text-foreground",
					)}
					onClick={column.getToggleSortingHandler()}
					type="button"
				>
					{content}
					<SortGlyph direction={sorted} />
				</button>
			) : (
				content
			)}
		</TableHead>
	);
}

function BodyCell<TData>({ cell }: Readonly<{ cell: Cell<TData, unknown> }>) {
	const meta = readColumnMeta(cell.column.columnDef.meta);
	const className = cn(
		"py-2.5 group-data-[density=compact]/data-table:py-1 group-data-[density=compact]/data-table:text-xs",
		alignClass(meta.align),
		meta.className,
	);
	const content = flexRender(cell.column.columnDef.cell, cell.getContext());
	if (meta.rowHeader) {
		return (
			<th
				className={cn("px-3 align-middle font-normal whitespace-nowrap", className)}
				data-slot="table-cell"
				scope="row"
			>
				{content}
			</th>
		);
	}
	return <TableCell className={className}>{content}</TableCell>;
}

/** Native checkbox that can show the mixed state. */
function SelectBox({
	checked,
	indeterminate = false,
	label,
	onChange,
}: Readonly<{
	checked: boolean;
	indeterminate?: boolean;
	label: string;
	onChange: (next: boolean) => void;
}>) {
	const ref = React.useRef<HTMLInputElement>(null);
	// `indeterminate` is a DOM property React never reconciles and the browser
	// clears on activation, so it is re-applied after every commit...
	React.useEffect(() => {
		if (ref.current !== null) ref.current.indeterminate = indeterminate;
	});
	return (
		<input
			aria-label={label}
			checked={checked}
			className="accent-primary focus-visible:ring-ring/50 size-4 rounded-sm outline-none focus-visible:ring-[3px] pointer-coarse:size-6"
			onChange={(event) => {
				const next = event.target.checked;
				// ...and right after activation too: when the parent rejects the change
				// nothing re-renders, so the cleared mixed state would otherwise stay.
				event.target.indeterminate = indeterminate;
				onChange(next);
			}}
			ref={ref}
			type="checkbox"
		/>
	);
}

/** Leading control columns, built only when the matching feature is on. */
function controlColumns<TData>(
	selectable: boolean,
	expandable: boolean,
	tableId: string,
): ColumnDef<TData>[] {
	const out: ColumnDef<TData>[] = [];
	if (expandable) {
		out.push({
			cell: ({ row }) => (
				<button
					aria-controls={row.getIsExpanded() ? `${tableId}-detail-${row.id}` : undefined}
					aria-expanded={row.getIsExpanded()}
					aria-label={row.getIsExpanded() ? "Collapse row" : "Expand row"}
					className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 items-center justify-center rounded-sm outline-none focus-visible:ring-[3px] pointer-coarse:size-11"
					onClick={(event) => {
						event.stopPropagation();
						row.toggleExpanded();
					}}
					type="button"
				>
					<CaretRightIcon
						aria-hidden="true"
						className={cn(
							"size-3.5 transition-transform motion-reduce:transition-none",
							row.getIsExpanded() && "rotate-90",
						)}
					/>
				</button>
			),
			enableHiding: false,
			enableSorting: false,
			header: () => <span className="sr-only">Expand</span>,
			id: EXPAND_ID,
			meta: { className: "w-8 pr-0", headerClassName: "w-8 pr-0" },
		});
	}
	if (selectable) {
		out.push({
			cell: ({ row }) => (
				<SelectBox
					checked={row.getIsSelected()}
					label={`Select row ${row.index + 1}`}
					onChange={(next) => row.toggleSelected(next)}
				/>
			),
			enableHiding: false,
			enableSorting: false,
			header: ({ table }) => (
				<SelectBox
					checked={table.getIsAllRowsSelected()}
					indeterminate={table.getIsSomeRowsSelected()}
					label="Select all rows"
					onChange={(next) => table.toggleAllRowsSelected(next)}
				/>
			),
			id: SELECT_ID,
			meta: { className: "w-8 pr-0", headerClassName: "w-8 pr-0" },
		});
	}
	return out;
}

/** Whole, non-negative, finite skeleton row count; anything else renders none. */
function skeletonRowCount(requested: number): number {
	return Number.isFinite(requested) ? Math.max(0, Math.floor(requested)) : 0;
}

function isRowTarget(event: React.KeyboardEvent): HTMLElement | null {
	const target = event.target;
	if (!(target instanceof HTMLElement)) return null;
	// A table nested in a detail panel bubbles its keys through this tbody too.
	if (target.closest("tbody") !== event.currentTarget) return null;
	return target.matches("tr[data-row-index]") ? target : null;
}

/**
 * Accessible, sortable, expandable data table for dense logs and lists.
 *
 * @example
 * ```tsx
 * <DataTable
 *   label="Events"
 *   data={events}
 *   columns={columns}
 *   getRowId={(e) => e.id}
 *   renderDetail={(e) => <pre>{JSON.stringify(e, null, 2)}</pre>}
 * />
 * ```
 */
/** Controls that would otherwise add a tab stop to every row. */
const ROW_CONTROLS = "a[href], button, input, select, textarea, [tabindex='0']";
/** Marks a control whose tabindex was suppressed, and keeps what it had. */
const ROVING_MARK = "data-roving-tab";
const ROVING_ORIGINAL = "data-roving-tabindex";

/**
 * Puts only the active row's controls in the tab order. A suppressed control is
 * found again through its marker (a custom `tabindex=0` element stops matching
 * {@link ROW_CONTROLS} once set to -1) and gets its original tabindex back.
 */
function applyRovingTabindex(body: HTMLElement, activeIndex: number): void {
	const selector = `${ROW_CONTROLS}, [${ROVING_MARK}]`;
	for (const row of body.querySelectorAll<HTMLElement>("tr[data-slot='table-row']")) {
		// Rows of a table nested in a detail panel manage themselves.
		if (row.closest("tbody") !== body) continue;
		const isActive = Number(row.dataset.rowIndex) === activeIndex;
		for (const control of row.querySelectorAll<HTMLElement>(selector)) {
			if (control.closest("tr[data-slot='table-row']") !== row) continue;
			const suppressed = control.hasAttribute(ROVING_MARK);
			if (isActive) {
				if (!suppressed) continue;
				const original = control.getAttribute(ROVING_ORIGINAL);
				if (original === null || original === "") control.removeAttribute("tabindex");
				else control.setAttribute("tabindex", original);
				control.removeAttribute(ROVING_MARK);
				control.removeAttribute(ROVING_ORIGINAL);
			} else if (!suppressed && control.getAttribute("tabindex") !== "-1") {
				control.setAttribute(ROVING_ORIGINAL, control.getAttribute("tabindex") ?? "");
				control.setAttribute(ROVING_MARK, "true");
				control.setAttribute("tabindex", "-1");
			}
		}
	}
}

function DataTable<TData>({
	className,
	columnVisibility: columnVisibilityProp,
	columns,
	data,
	defaultDensity = "comfortable",
	defaultSorting = NO_SORTING,
	density: densityProp,
	emptyState,
	enableRowSelection = false,
	expanded: expandedProp,
	footer,
	getRowId,
	label,
	loading = false,
	loadingRows = 8,
	manualSorting = false,
	scrollClassName,
	onColumnVisibilityChange,
	onDensityChange,
	onExpandedChange,
	onRowActivate,
	onRowSelectionChange,
	onSortingChange,
	renderDetail,
	rowClassName,
	rowSelection: rowSelectionProp,
	showColumnMenu = true,
	showDensityToggle = true,
	sorting: sortingProp,
	stickyHeader = true,
	toolbar,
	toolbarEnd,
}: Readonly<DataTableProps<TData>>) {
	const tableId = React.useId();
	const expandable = renderDetail !== undefined;

	const [sorting, setSorting] = useControllable(sortingProp, defaultSorting, onSortingChange);
	const [visibility, setVisibility] = useControllable(
		columnVisibilityProp,
		NO_FLAGS,
		onColumnVisibilityChange,
	);
	const [expanded, setExpanded] = useControllable(expandedProp, NO_FLAGS, onExpandedChange);
	const [selection, setSelection] = useControllable(
		rowSelectionProp,
		NO_FLAGS,
		onRowSelectionChange,
	);
	const [density, setDensity] = useControllable(densityProp, defaultDensity, onDensityChange);

	const allColumns = React.useMemo(
		() => [...controlColumns<TData>(enableRowSelection, expandable, tableId), ...columns],
		[columns, enableRowSelection, expandable, tableId],
	);

	const table = useReactTable<TData>({
		columns: allColumns,
		data: data as TData[],
		enableRowSelection,
		enableSortingRemoval: true,
		getCoreRowModel: getCoreRowModel(),
		getRowCanExpand: () => expandable,
		getRowId,
		getSortedRowModel: getSortedRowModel(),
		manualSorting,
		onColumnVisibilityChange: (updater) =>
			setVisibility((previous) => resolveUpdater(updater, previous)),
		onExpandedChange: (updater) =>
			setExpanded((previous) => {
				const next = resolveUpdater(updater, previous);
				return next === true ? previous : next;
			}),
		onRowSelectionChange: (updater) =>
			setSelection((previous) => resolveUpdater(updater, previous)),
		onSortingChange: (updater) => setSorting((previous) => resolveUpdater(updater, previous)),
		state: { columnVisibility: visibility, expanded, rowSelection: selection, sorting },
	});

	const rows = table.getRowModel().rows;
	const leafColumns = table.getVisibleLeafColumns();
	const optionalColumns = table.getAllLeafColumns().filter((column) => column.getCanHide());
	// Visible data columns the user cannot hide (the built-in select/expand
	// columns are not data) keep the table non-empty on their own.
	const visibleFixedData = leafColumns.filter(
		(column) => !column.getCanHide() && column.id !== SELECT_ID && column.id !== EXPAND_ID,
	).length;
	const visibleOptional = optionalColumns.filter((column) => column.getIsVisible()).length;

	// Roving focus: exactly one row is in the tab order.
	const [activeIndex, setActiveIndex] = React.useState(0);
	const rowRefs = React.useRef(new Map<number, HTMLTableRowElement>());
	const clampedActive = Math.min(activeIndex, Math.max(rows.length - 1, 0));
	// Keep the state in step with what is shown, so a row count that shrinks and
	// grows again does not bring back a tab stop at a long-gone index.
	React.useEffect(() => {
		if (clampedActive !== activeIndex) setActiveIndex(clampedActive);
	}, [clampedActive, activeIndex]);
	const bodyRef = React.useRef<HTMLTableSectionElement>(null);

	// Controls inside a row (buttons, links, inputs) are only in the tab order for
	// the active row, so a long table is one Tab stop plus the active row's own
	// controls rather than hundreds. Tab from the focused row reaches them.
	// Re-applied when the active row or the rendered rows/columns change, and by
	// an observer for controls a cell mounts later on its own.
	const activeRef = React.useRef(clampedActive);
	React.useEffect(() => {
		activeRef.current = clampedActive;
		if (bodyRef.current !== null) applyRovingTabindex(bodyRef.current, clampedActive);
	}, [clampedActive, rows, leafColumns]);
	React.useEffect(() => {
		const body = bodyRef.current;
		if (body === null || typeof MutationObserver === "undefined") return;
		const observer = new MutationObserver(() => applyRovingTabindex(body, activeRef.current));
		observer.observe(body, { childList: true, subtree: true });
		return () => observer.disconnect();
	}, []);

	const focusRow = React.useCallback((index: number) => {
		setActiveIndex(index);
		rowRefs.current.get(index)?.focus();
	}, []);

	/** Runs the row's action; false when it has none, so the key stays native. */
	const activate = (row: Row<TData>, isSpace: boolean): boolean => {
		if (expandable) row.toggleExpanded();
		else if (isSpace && enableRowSelection && row.getCanSelect()) row.toggleSelected();
		else if (onRowActivate !== undefined) onRowActivate(row.original);
		else return false;
		return true;
	};

	const onBodyKeyDown = (event: React.KeyboardEvent<HTMLTableSectionElement>) => {
		const rowElement = isRowTarget(event);
		if (rowElement === null || event.altKey || event.ctrlKey || event.metaKey) return;
		const index = Number(rowElement.dataset.rowIndex);
		const last = rows.length - 1;
		const row = rows[index];
		if (row === undefined) return;
		let handled = true;
		switch (event.key) {
			case "ArrowDown":
			case "j":
				focusRow(Math.min(index + 1, last));
				break;
			case "ArrowUp":
			case "k":
				focusRow(Math.max(index - 1, 0));
				break;
			case "Home":
				focusRow(0);
				break;
			case "End":
				focusRow(last);
				break;
			case "Enter":
			case " ":
				handled = activate(row, event.key === " ");
				break;
			case "ArrowRight":
				if (expandable && !row.getIsExpanded()) row.toggleExpanded(true);
				break;
			case "ArrowLeft":
				if (expandable && row.getIsExpanded()) row.toggleExpanded(false);
				break;
			default:
				handled = false;
		}
		if (handled) event.preventDefault();
	};

	const showSkeleton = loading && data.length === 0;
	const menuItems = optionalColumns.map((column) => {
		const meta = readColumnMeta(column.columnDef.meta);
		const header = column.columnDef.header;
		return {
			disabled: column.getIsVisible() && visibleOptional + visibleFixedData <= 1,
			id: column.id,
			label: meta.label ?? (typeof header === "string" ? header : column.id),
			visible: column.getIsVisible(),
		};
	});
	const renderColumnMenu = showColumnMenu && menuItems.length > 0;
	const hasBuiltInControls = renderColumnMenu || showDensityToggle;

	return (
		<div
			className={cn("group/data-table flex min-h-0 flex-col gap-2", className)}
			data-density={density}
			data-slot="data-table"
		>
			{toolbar !== undefined || toolbarEnd !== undefined || hasBuiltInControls ? (
				<div
					className="flex flex-wrap items-center justify-between gap-2"
					data-slot="data-table-toolbar"
				>
					<div className="flex min-w-0 flex-wrap items-center gap-2">{toolbar}</div>
					<div className="flex flex-wrap items-center gap-2">
						{toolbarEnd}
						{renderColumnMenu ? (
							<ColumnMenu
								items={menuItems}
								onToggle={(id, visible) => table.getColumn(id)?.toggleVisibility(visible)}
							/>
						) : null}
						{showDensityToggle ? <DensityToggle density={density} onChange={setDensity} /> : null}
					</div>
				</div>
			) : null}
			{/*
			 * `relative` makes this the containing block of absolutely positioned
			 * descendants (screen-reader-only live regions, popovers anchored in a
			 * cell). Without it they are placed against an ancestor outside the
			 * scroll area and widen the page instead of scrolling with the table.
			 */}
			<div
				className={cn(
					"border-border relative min-h-0 flex-1 overflow-auto rounded-md border",
					scrollClassName,
				)}
				data-slot="data-table-scroll"
			>
				<table
					aria-busy={loading || undefined}
					aria-label={label}
					className="w-full caption-bottom text-sm"
					data-slot="data-table-table"
				>
					<thead
						className={cn(
							"bg-surface [&_tr]:border-b [&_tr]:border-border",
							stickyHeader && "sticky top-0 z-10 shadow-[0_1px_0_var(--color-border)]",
						)}
						data-slot="table-header"
					>
						{table.getHeaderGroups().map((group) => (
							<tr key={group.id}>
								{group.headers.map((header) => (
									<HeaderCell header={header} key={header.id} />
								))}
							</tr>
						))}
					</thead>
					<tbody data-slot="table-body" onKeyDown={onBodyKeyDown} ref={bodyRef}>
						{showSkeleton
							? Array.from({ length: skeletonRowCount(loadingRows) }, (_, index) => (
									<tr
										className="border-border border-b"
										data-slot="data-table-skeleton"
										key={`skeleton-${index}`}
									>
										{leafColumns.map((column) => (
											<TableCell
												className="py-2.5 group-data-[density=compact]/data-table:py-1"
												key={column.id}
											>
												<Skeleton aria-hidden="true" className="h-4 w-full max-w-40" />
											</TableCell>
										))}
									</tr>
								))
							: null}
						{!showSkeleton && rows.length === 0 ? (
							<tr data-slot="data-table-empty">
								<TableCell
									className="text-muted-foreground py-10 text-center whitespace-normal"
									colSpan={Math.max(leafColumns.length, 1)}
								>
									{emptyState ?? "No results"}
								</TableCell>
							</tr>
						) : null}
						{showSkeleton
							? null
							: rows.map((row, index) => {
									const open = row.getIsExpanded();
									return (
										<React.Fragment key={row.id}>
											<tr
												className={cn(
													"border-border hover:bg-card data-[state=selected]:bg-card focus-visible:bg-card focus-visible:outline-ring border-b outline-none transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2",
													open && "bg-card/60",
													rowClassName?.(row.original),
												)}
												data-row-index={index}
												data-slot="table-row"
												data-state={row.getIsSelected() ? "selected" : undefined}
												onFocus={() => setActiveIndex(index)}
												ref={(element) => {
													if (element === null) rowRefs.current.delete(index);
													else rowRefs.current.set(index, element);
												}}
												tabIndex={index === clampedActive ? 0 : -1}
											>
												{row.getVisibleCells().map((cell) => (
													<BodyCell cell={cell} key={cell.id} />
												))}
											</tr>
											{open && renderDetail !== undefined ? (
												<tr
													className="border-border bg-background/40 border-b"
													data-slot="data-table-detail"
													id={`${tableId}-detail-${row.id}`}
												>
													<td className="p-0" colSpan={Math.max(leafColumns.length, 1)}>
														<div className="px-4 py-3">{renderDetail(row.original)}</div>
													</td>
												</tr>
											) : null}
										</React.Fragment>
									);
								})}
					</tbody>
				</table>
			</div>
			{footer !== undefined ? <div data-slot="data-table-footer">{footer}</div> : null}
		</div>
	);
}

export { DataTable, type DataTableProps };
