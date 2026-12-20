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
 * comfortable/compact density toggle. Both are plain disclosure / pressed-state
 * buttons (no portal), so they work the same in every host and are easy to
 * drive from the keyboard: Esc closes the menu and returns focus to its button.
 *
 * @module @resq-systems/ui/components/data-table/data-table-toolbar
 */

"use client";

import { ColumnsIcon, RowsIcon } from "@phosphor-icons/react";
import * as React from "react";

import { cn } from "../../lib/utils.js";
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
	const [open, setOpen] = React.useState(false);
	const rootRef = React.useRef<HTMLDivElement>(null);
	const buttonRef = React.useRef<HTMLButtonElement>(null);
	const panelId = React.useId();

	React.useEffect(() => {
		if (!open) return;
		const onPointerDown = (event: PointerEvent) => {
			if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
			setOpen(false);
		};
		const onKeyDown = (event: KeyboardEvent) => {
			// One Escape closes one thing: leave it to whoever already handled it,
			// and keep it from reaching a surrounding dialog or dismiss stack.
			if (event.key !== "Escape" || event.defaultPrevented) return;
			event.preventDefault();
			event.stopPropagation();
			setOpen(false);
			buttonRef.current?.focus();
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [open]);

	const hidden = items.filter((item) => !item.visible).length;

	return (
		<div className="relative" data-slot="data-table-columns" ref={rootRef}>
			<button
				aria-controls={open ? panelId : undefined}
				aria-expanded={open}
				aria-haspopup="true"
				className={CONTROL}
				onClick={() => setOpen((current) => !current)}
				ref={buttonRef}
				type="button"
			>
				<ColumnsIcon aria-hidden="true" className="size-3.5" />
				Columns{hidden > 0 ? ` (${hidden} hidden)` : ""}
			</button>
			{open ? (
				<div
					aria-label="Visible columns"
					className="border-border bg-surface absolute right-0 z-20 mt-1 min-w-44 rounded-md border p-1 shadow-lg"
					id={panelId}
					role="group"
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
				</div>
			) : null}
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
