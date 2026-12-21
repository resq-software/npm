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
 * @fileoverview Shared types and small pure helpers for the DataTable family.
 *
 * @module @resq-systems/ui/components/data-table/data-table-types
 */

import type { ColumnDef } from "@tanstack/react-table";

/** Row density: `comfortable` for reading, `compact` for scanning long logs. */
type DataTableDensity = "comfortable" | "compact";

/** Column definition accepted by DataTable (a TanStack Table v8 `ColumnDef`). */
type DataTableColumn<TData> = ColumnDef<TData>;

/**
 * Optional presentation hints read from a column's `meta`.
 * Unknown or malformed meta is ignored, never thrown on.
 */
interface DataTableColumnMeta {
	/** Alignment of header and cells. Defaults to `start`. */
	align?: "start" | "center" | "end";
	/** Extra classes for body cells in this column. */
	className?: string;
	/** Extra classes for the header cell. */
	headerClassName?: string;
	/** Name shown in the column menu when `header` is not a plain string. */
	label?: string;
	/** Render this column's cells as row headers (`th scope="row"`) so a row has an accessible name. */
	rowHeader?: boolean;
}

/** Keyed boolean maps used for visibility, expansion and selection. */
type DataTableFlags = Record<string, boolean>;

/** Resolve a React-style updater against the previous value. */
function resolveUpdater<T>(updater: T | ((previous: T) => T), previous: T): T {
	return typeof updater === "function" ? (updater as (previous: T) => T)(previous) : updater;
}

const ALIGNS = new Set(["start", "center", "end"]);

/** Narrow an arbitrary `meta` value to the hints DataTable understands. */
function readColumnMeta(meta: unknown): DataTableColumnMeta {
	if (typeof meta !== "object" || meta === null) return {};
	const raw = meta as Record<string, unknown>;
	const out: DataTableColumnMeta = {};
	if (typeof raw.align === "string" && ALIGNS.has(raw.align)) {
		out.align = raw.align as DataTableColumnMeta["align"];
	}
	if (typeof raw.className === "string") out.className = raw.className;
	if (typeof raw.headerClassName === "string") out.headerClassName = raw.headerClassName;
	if (typeof raw.label === "string") out.label = raw.label;
	if (raw.rowHeader === true) out.rowHeader = true;
	return out;
}

export {
	type DataTableColumn,
	type DataTableColumnMeta,
	type DataTableDensity,
	type DataTableFlags,
	readColumnMeta,
	resolveUpdater,
};
