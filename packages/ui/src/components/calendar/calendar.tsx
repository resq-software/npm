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
 * @fileoverview Calendar component family — date-picker UI built on
 * `react-day-picker` v10. Supports single, range, and multi-select
 * modes (forwarded via the `mode` prop). Header navigation, weekday
 * labels, and day buttons are all themed against the design tokens
 * and use the shared `Button` primitive for the chevrons.
 *
 * Exports `Calendar` (the surface) and `CalendarDayButton` (the
 * individual day cell, exposed for callers that need to render a
 * custom day with the same hover/focus/selected states).
 *
 * @module @resq-systems/ui/components/calendar/calendar
 */

"use client";

import { CaretDownIcon, CaretLeftIcon, CaretRightIcon } from "@phosphor-icons/react";
import * as React from "react";
import {
	type ChevronProps,
	type DayButton,
	type DayButtonProps,
	DayPicker,
	getDefaultClassNames,
	type Locale,
	type RootProps,
	useDayPicker,
	type WeekNumberProps,
} from "react-day-picker";

import { cn } from "../../lib/utils.js";
import { Button, buttonVariants } from "../button/button.js";

//#region Slots
// react-day-picker renders these as component types. They live at module
// scope so their identity is stable: a component defined inside `Calendar`
// would be a new type on every render, and React would unmount and remount
// every day button, chevron and week-number cell each time.

/** Navigation chevron in the design system's light icon weight. */
function CalendarChevron({ className, orientation, ...props }: Readonly<ChevronProps>) {
	if (orientation === "left") {
		return <CaretLeftIcon className={cn("size-4", className)} weight="light" {...props} />;
	}

	if (orientation === "right") {
		return <CaretRightIcon className={cn("size-4", className)} weight="light" {...props} />;
	}

	return <CaretDownIcon className={cn("size-4", className)} weight="light" {...props} />;
}

/** Day cell button that reads the calendar's locale from the picker context. */
function CalendarContextDayButton(props: Readonly<DayButtonProps>) {
	const { dayPickerProps } = useDayPicker();
	return <CalendarDayButton locale={dayPickerProps.locale} {...props} />;
}

/** Calendar root, tagged with `data-slot="calendar"`. */
function CalendarRoot({ className, rootRef, ...props }: Readonly<RootProps>) {
	return <div className={cn(className)} data-slot="calendar" ref={rootRef} {...props} />;
}

/** Week-number cell; keeps the `week` object off the DOM. */
function CalendarWeekNumber({ children, week: _week, ...props }: Readonly<WeekNumberProps>) {
	return (
		<td {...props}>
			<div className="flex size-(--cell-size) items-center justify-center text-center">
				{children}
			</div>
		</td>
	);
}

const CALENDAR_SLOTS = {
	Chevron: CalendarChevron,
	DayButton: CalendarContextDayButton,
	Root: CalendarRoot,
	WeekNumber: CalendarWeekNumber,
} as const;

//#endregion

/**
 * Themed month grid built on `react-day-picker`; forwards its props and applies
 * the design system's navigation icons, day styling, and range/selection states.
 *
 * @see {@link CalendarDayButton}
 */
function Calendar({
	buttonVariant = "outline",
	captionLayout = "label",
	className,
	classNames,
	components,
	formatters,
	locale,
	showOutsideDays = true,
	...props
}: Readonly<
	React.ComponentProps<typeof DayPicker> & {
		buttonVariant?: React.ComponentProps<typeof Button>["variant"];
	}
>) {
	const defaultClassNames = getDefaultClassNames();

	return (
		<DayPicker
			captionLayout={captionLayout}
			className={cn(
				"p-3 [--cell-radius:6px] [--cell-size:--spacing(8)] bg-card border border-border rounded-lg shadow-md group/calendar in-data-[slot=card-content]:bg-transparent in-data-[slot=popover-content]:bg-transparent",
				String.raw`rtl:**:[.rdp-button\_next>svg]:rotate-180`,
				String.raw`rtl:**:[.rdp-button\_previous>svg]:rotate-180`,
				className,
			)}
			classNames={{
				button_next: cn(
					buttonVariants({ variant: buttonVariant }),
					"size-(--cell-size) aria-disabled:opacity-50 p-0 select-none",
					defaultClassNames.button_next,
				),
				button_previous: cn(
					buttonVariants({ variant: buttonVariant }),
					"size-(--cell-size) aria-disabled:opacity-50 p-0 select-none",
					defaultClassNames.button_previous,
				),
				caption_label: cn(
					"select-none text-foreground",
					captionLayout === "label"
						? "font-display text-base font-bold tracking-[-0.03em]"
						: "rounded-(--cell-radius) flex items-center gap-1 font-mono text-[10px] font-medium uppercase tracking-[0.14em] [&>svg]:text-hint [&>svg]:size-3.5",
					defaultClassNames.caption_label,
				),
				day: cn(
					"relative w-full rounded-(--cell-radius) h-full p-0 text-center [&:last-child[data-selected=true]_button]:rounded-r-(--cell-radius) group/day aspect-square select-none",
					props.showWeekNumber
						? "[&:nth-child(2)[data-selected=true]_button]:rounded-l-(--cell-radius)"
						: "[&:first-child[data-selected=true]_button]:rounded-l-(--cell-radius)",
					defaultClassNames.day,
				),
				disabled: cn("text-muted-foreground opacity-50", defaultClassNames.disabled),
				dropdown: cn("absolute bg-popover inset-0 opacity-0", defaultClassNames.dropdown),
				dropdown_root: cn("relative rounded-(--cell-radius)", defaultClassNames.dropdown_root),
				dropdowns: cn(
					"w-full flex items-center justify-center h-(--cell-size) gap-1.5 font-mono text-[10px] font-medium uppercase tracking-[0.14em]",
					defaultClassNames.dropdowns,
				),
				hidden: cn("invisible", defaultClassNames.hidden),
				month: cn("flex flex-col w-full gap-4", defaultClassNames.month),
				month_caption: cn(
					"flex items-center justify-center h-(--cell-size) w-full px-(--cell-size)",
					defaultClassNames.month_caption,
				),
				months: cn("flex gap-4 flex-col md:flex-row relative", defaultClassNames.months),
				nav: cn(
					"flex items-center gap-1 w-full absolute top-0 inset-x-0 justify-between",
					defaultClassNames.nav,
				),
				outside: cn("text-hint aria-selected:text-hint", defaultClassNames.outside),
				range_end: cn(
					"rounded-r-(--cell-radius) bg-primary/18 relative after:bg-primary/18 after:absolute after:inset-y-0 after:w-4 after:left-0 -z-0 isolate",
					defaultClassNames.range_end,
				),
				range_middle: cn("rounded-none", defaultClassNames.range_middle),
				range_start: cn(
					"rounded-l-(--cell-radius) bg-primary/18 relative after:bg-primary/18 after:absolute after:inset-y-0 after:w-4 after:right-0 -z-0 isolate",
					defaultClassNames.range_start,
				),
				root: cn("w-fit", defaultClassNames.root),
				month_grid: "w-full border-collapse",
				today: cn(
					"bg-surface border border-border text-foreground rounded-(--cell-radius) data-[selected=true]:rounded-none",
					defaultClassNames.today,
				),
				week: cn("flex w-full mt-2", defaultClassNames.week),
				week_number: cn(
					"text-[0.8rem] select-none text-muted-foreground",
					defaultClassNames.week_number,
				),
				week_number_header: cn("select-none w-(--cell-size)", defaultClassNames.week_number_header),
				weekday: cn(
					"text-hint rounded-(--cell-radius) flex-1 font-mono text-[10px] font-medium uppercase tracking-[0.14em] select-none",
					defaultClassNames.weekday,
				),
				weekdays: cn("flex", defaultClassNames.weekdays),
				...classNames,
			}}
			components={{ ...CALENDAR_SLOTS, ...components }}
			formatters={{
				formatMonthDropdown: (date) => date.toLocaleString(locale?.code, { month: "short" }),
				...formatters,
			}}
			locale={locale}
			showOutsideDays={showOutsideDays}
			{...props}
		/>
	);
}

/**
 * Renders one day cell as a button, reflecting today/selected/range-edge states.
 *
 * Moves DOM focus to its own button whenever react-day-picker marks the day as
 * `modifiers.focused`, keeping keyboard navigation in sync with the rendered
 * grid.
 */
function CalendarDayButton({
	className,
	day,
	locale,
	modifiers,
	...props
}: Readonly<React.ComponentProps<typeof DayButton> & { locale?: Partial<Locale> }>) {
	const defaultClassNames = getDefaultClassNames();

	const ref = React.useRef<HTMLButtonElement>(null);
	React.useEffect(() => {
		if (modifiers.focused) {
			ref.current?.focus();
		}
	}, [modifiers.focused]);

	return (
		<Button
			className={cn(
				"data-[selected-single=true]:bg-primary data-[selected-single=true]:text-primary-foreground data-[range-middle=true]:bg-primary/18 data-[range-middle=true]:text-foreground data-[range-start=true]:bg-primary data-[range-start=true]:text-primary-foreground data-[range-end=true]:bg-primary data-[range-end=true]:text-primary-foreground group-data-[focused=true]/day:border-ring group-data-[focused=true]/day:ring-ring/50 hover:bg-surface relative isolate z-10 flex aspect-square size-auto w-full min-w-(--cell-size) flex-col gap-1 border-0 leading-none text-sm font-medium group-data-[focused=true]/day:relative group-data-[focused=true]/day:z-10 group-data-[focused=true]/day:ring-[3px] data-[range-end=true]:rounded-(--cell-radius) data-[range-end=true]:rounded-r-(--cell-radius) data-[range-middle=true]:rounded-none data-[range-start=true]:rounded-(--cell-radius) data-[range-start=true]:rounded-l-(--cell-radius) [&>span]:font-mono [&>span]:text-[10px] [&>span]:uppercase [&>span]:tracking-[0.12em] [&>span]:opacity-70",
				defaultClassNames.day,
				className,
			)}
			data-day={day.date.toLocaleDateString(locale?.code)}
			data-range-end={modifiers.range_end}
			data-range-middle={modifiers.range_middle}
			data-range-start={modifiers.range_start}
			data-selected-single={
				modifiers.selected &&
				!modifiers.range_start &&
				!modifiers.range_end &&
				!modifiers.range_middle
			}
			ref={ref}
			size="icon"
			variant="ghost"
			{...props}
		/>
	);
}

export { Calendar, CalendarDayButton };
