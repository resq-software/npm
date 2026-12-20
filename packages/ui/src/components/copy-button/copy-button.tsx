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
 * @fileoverview CopyButton — a small icon button that copies a string to the
 * clipboard and confirms it. The accessible name reflects the state
 * ("Copy <label>" → "Copied <label>" / "Copy failed"), and a polite live
 * region announces the result once, only when it changes.
 *
 * @module @resq-systems/ui/components/copy-button/copy-button
 */

"use client";

import { CheckIcon, CopyIcon, WarningIcon } from "@phosphor-icons/react";
import * as React from "react";

import { cn } from "../../lib/utils.js";

type CopyState = "idle" | "copied" | "failed";

interface CopyButtonProps
	extends Omit<React.ComponentProps<"button">, "children" | "onClick" | "value"> {
	/** Text placed on the clipboard. */
	value: string;
	/** What is being copied, used in the accessible name ("Copy <label>"). */
	label?: string;
	/** How long the confirmation stays visible, in milliseconds. */
	resetAfterMs?: number;
	/** Called after the clipboard write settles. */
	onCopied?: (result: "copied" | "failed", value: string) => void;
}

/** Writes to the async Clipboard API; resolves false when unavailable or refused. */
async function writeClipboard(text: string): Promise<boolean> {
	try {
		if (typeof navigator === "undefined" || navigator.clipboard === undefined) return false;
		await navigator.clipboard.writeText(text);
		return true;
	} catch {
		return false;
	}
}

/**
 * Icon button that copies `value`. Renders a 24 px target (44 px on coarse
 * pointers); clicks do not bubble, so it is safe inside clickable rows.
 */
function CopyButton({
	className,
	label = "value",
	onCopied,
	resetAfterMs = 1500,
	value,
	...props
}: Readonly<CopyButtonProps>) {
	const [state, setState] = React.useState<CopyState>("idle");
	const timer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

	React.useEffect(
		() => () => {
			if (timer.current !== null) clearTimeout(timer.current);
		},
		[],
	);

	const handleClick = React.useCallback(
		(event: React.MouseEvent<HTMLButtonElement>) => {
			event.stopPropagation();
			void writeClipboard(value).then((ok) => {
				const result = ok ? "copied" : "failed";
				setState(result);
				onCopied?.(result, value);
				if (timer.current !== null) clearTimeout(timer.current);
				timer.current = setTimeout(() => setState("idle"), resetAfterMs);
			});
		},
		[onCopied, resetAfterMs, value],
	);

	const name =
		state === "copied" ? `Copied ${label}` : state === "failed" ? "Copy failed" : `Copy ${label}`;
	const Glyph = state === "copied" ? CheckIcon : state === "failed" ? WarningIcon : CopyIcon;

	return (
		<>
			<button
				aria-label={name}
				className={cn(
					"text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-none transition-colors focus-visible:ring-[3px] pointer-coarse:size-11 [&_svg]:size-3.5",
					state === "copied" && "text-success-text",
					state === "failed" && "text-destructive-text",
					className,
				)}
				data-slot="copy-button"
				data-state={state}
				onClick={handleClick}
				type="button"
				{...props}
			>
				<Glyph aria-hidden="true" />
			</button>
			<span aria-live="polite" className="sr-only" data-slot="copy-button-status" role="status">
				{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : ""}
			</span>
		</>
	);
}

export { CopyButton, type CopyButtonProps };
