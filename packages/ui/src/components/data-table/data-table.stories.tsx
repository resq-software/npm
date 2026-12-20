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

import type { Meta, StoryObj } from "@storybook/react";
import * as React from "react";

import { CopyButton } from "../copy-button/index";
import { type DataTableColumn, DataTable, type DataTableDensity } from "./index";

interface LogEntry {
	id: string;
	at: string;
	level: "info" | "warn" | "error";
	source: string;
	message: string;
	detail: Record<string, string | number>;
}

const LEVELS = ["info", "warn", "error"] as const;

const ENTRIES: readonly LogEntry[] = Array.from({ length: 40 }, (_, index) => ({
	at: new Date(Date.UTC(2026, 0, 1, 12, 0, index * 7)).toISOString(),
	detail: { attempt: (index % 3) + 1, latencyMs: 12 + index * 3 },
	id: `evt-${String(index + 1).padStart(4, "0")}`,
	level: LEVELS[index % 3] ?? "info",
	message: `Operation ${index + 1} finished`,
	source: index % 2 === 0 ? "gateway" : "worker",
}));

const COLUMNS: readonly DataTableColumn<LogEntry>[] = [
	{ accessorKey: "id", header: "Id", meta: { className: "font-mono" } },
	{ accessorKey: "at", header: "Time (UTC)", meta: { className: "font-mono" } },
	{ accessorKey: "level", header: "Level" },
	{ accessorKey: "source", header: "Source" },
	{
		accessorKey: "message",
		cell: ({ row }) => (
			<span className="inline-flex items-center gap-1">
				{row.original.message}
				<CopyButton label="message" value={row.original.message} />
			</span>
		),
		header: "Message",
	},
];

const meta: Meta<typeof DataTable<LogEntry>> = {
	component: DataTable,
	tags: ["autodocs"],
	title: "Data/Data Table",
};

export default meta;
type Story = StoryObj<typeof DataTable<LogEntry>>;

const base = {
	columns: COLUMNS,
	data: ENTRIES,
	getRowId: (row: LogEntry) => row.id,
	label: "Event log",
	scrollClassName: "max-h-96",
};

/** Sortable columns, a column menu, a density toggle and a sticky header. */
export const Default: Story = { args: base };

/** Rows expand to a detail panel; Enter / Space toggle the focused row. */
export const ExpandableRows: Story = {
	args: {
		...base,
		renderDetail: (row: LogEntry) => (
			<pre className="font-mono text-xs">{JSON.stringify(row.detail, null, 2)}</pre>
		),
	},
};

export const WithSelection: Story = { args: { ...base, enableRowSelection: true } };

export const Compact: Story = { args: { ...base, defaultDensity: "compact" } };

export const Loading: Story = { args: { ...base, data: [], loading: true } };

export const Empty: Story = {
	args: { ...base, data: [], emptyState: "No events recorded yet." },
};

/*
 * Hooks live in a component, not in `render`: tooling such as the axe audit
 * calls `render(args)` as a plain function, outside a React render.
 */
function ControlledDensityTable(props: React.ComponentProps<typeof DataTable<LogEntry>>) {
	const [density, setDensity] = React.useState<DataTableDensity>("compact");
	return <DataTable<LogEntry> {...props} density={density} onDensityChange={setDensity} />;
}

/** Density held by the host, as an app would persist it. */
export const ControlledDensity: Story = {
	render: (args) => <ControlledDensityTable {...args} />,
	args: base,
};
