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
 * @fileoverview Toolbar controls for DataTable: a column-visibility menu and a
 * comfortable/compact density toggle. The column menu is a Popover (so it joins
 * the Escape / outside-press dismissal stack); density is a pressed-state group.
 *
 * @module @resq-systems/ui/components/data-table/data-table-toolbar
 */

"use client";

import { ColumnsIcon, RowsIcon } from "@phosphor-icons/react";

import { cn } from "../../lib/utils.js";
import { Popover, PopoverContent, PopoverTrigger } from "../popover/popover.js";
import type { DataTableDensity } from "./data-table-types.js";

interface ColumnMenuItem {
	id: string;
	label: string;
	visible: boolean;
	/** Lets the host forbid hiding the last visible column. */
	disabled: boolean;
}

const CONTROL =
	"border-border text-muted-foreground hover:border-border-hover hover:text-foreground focus-visible:ring-ring/50 inline-flex h-7 items-center gap-1.5 rounded-md border bg-transparent px-2 font-mono text-[10px] uppercase tracking-[0.1em] outline-none transition-colors focus-visible:ring-[3px] pointer-coarse:h-11";

function ColumnMenu({
	items,
	onToggle,
}: Readonly<{
	items: readonly ColumnMenuItem[];
	onToggle: (id: string, visible: boolean) => void;
}>) {
	const hidden = items.filter((item) => !item.visible).length;

	// Radix Popover owns Escape and outside-press, so Columns takes its turn in
	// the dismissal stack: inside a Dialog, Escape closes Columns first and the
	// Dialog on the next press, and focus returns to this trigger.
	return (
		<div data-slot="data-table-columns">
			<Popover>
				<PopoverTrigger asChild>
					<button className={CONTROL} type="button">
						<ColumnsIcon aria-hidden="true" className="size-3.5" />
						Columns{hidden > 0 ? ` (${hidden} hidden)` : ""}
					</button>
				</PopoverTrigger>
				<PopoverContent
					align="end"
					aria-label="Visible columns"
					className="border-border bg-surface w-auto min-w-44 gap-0 rounded-md border p-1 shadow-lg ring-0"
					data-slot="data-table-columns-panel"
				>
					{items.map((item) => (
						<label
							className="hover:bg-card focus-within:bg-card flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-xs pointer-coarse:py-3"
							key={item.id}
						>
							<input
								checked={item.visible}
								className="accent-primary size-3.5"
								disabled={item.disabled}
								onChange={(event) => onToggle(item.id, event.target.checked)}
								type="checkbox"
							/>
							{item.label}
						</label>
					))}
				</PopoverContent>
			</Popover>
		</div>
	);
}

const DENSITIES: readonly { value: DataTableDensity; label: string }[] = [
	{ label: "Comfortable", value: "comfortable" },
	{ label: "Compact", value: "compact" },
];

function DensityToggle({
	density,
	onChange,
}: Readonly<{ density: DataTableDensity; onChange: (next: DataTableDensity) => void }>) {
	return (
		<fieldset
			aria-label="Row density"
			className="m-0 inline-flex min-w-0 gap-px border-0 p-0"
			data-slot="data-table-density"
		>
			{DENSITIES.map(({ label, value }) => (
				<button
					aria-pressed={density === value}
					className={cn(
						CONTROL,
						"aria-pressed:border-border-hover aria-pressed:bg-card aria-pressed:text-foreground",
					)}
					key={value}
					onClick={() => onChange(value)}
					title={`${label} rows`}
					type="button"
				>
					<RowsIcon
						aria-hidden="true"
						className={cn("size-3.5", value === "compact" && "scale-y-75")}
					/>
					{label}
				</button>
			))}
		</fieldset>
	);
}

export { ColumnMenu, type ColumnMenuItem, DensityToggle };
