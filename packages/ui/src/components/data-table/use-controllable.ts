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
 * @fileoverview `useControllable` — a value that is controlled when the
 * consumer passes it and local otherwise, so DataTable state (sorting,
 * visibility, expansion, density) can be persisted by the host or left alone.
 *
 * @module @resq-systems/ui/components/data-table/use-controllable
 */

"use client";

import * as React from "react";

import { resolveUpdater } from "./data-table-types.js";

/**
 * @param controlled - The consumer's value; `undefined` means uncontrolled.
 * @param initial - Starting value while uncontrolled.
 * @param onChange - Notified with every next value, controlled or not.
 */
function useControllable<T>(
	controlled: T | undefined,
	initial: T,
	onChange?: (next: T) => void,
): readonly [T, (updater: T | ((previous: T) => T)) => void] {
	const [inner, setInner] = React.useState<T>(initial);
	const isControlled = controlled !== undefined;
	const value = isControlled ? controlled : inner;
	// Snapshot updaters resolve against. It follows the committed value (never a
	// render that was discarded or suspended). While uncontrolled it runs ahead of
	// the commit, so back-to-back updates in one event accumulate.
	const latest = React.useRef(value);
	React.useLayoutEffect(() => {
		latest.current = value;
	}, [value]);
	// While controlled, the parent may reject a request (never pass it back), so a
	// request must not leak into the next event. Requests within one synchronous
	// event still accumulate: the pending value lives until the next microtask,
	// and separate user events are separate tasks, so it is always gone by then.
	// It also lapses as soon as the parent commits a newer value (say, a
	// normalised one via flushSync), because that value is the new truth.
	const pending = React.useRef<{ readonly value: T; readonly basis: T } | null>(null);

	const set = React.useCallback(
		(updater: T | ((previous: T) => T)) => {
			if (!isControlled) {
				const next = resolveUpdater(updater, latest.current);
				latest.current = next;
				setInner(next);
				onChange?.(next);
				return;
			}
			const committed = latest.current;
			const queued = pending.current;
			const base = queued !== null && Object.is(queued.basis, committed) ? queued.value : committed;
			const next = resolveUpdater(updater, base);
			if (queued === null) {
				queueMicrotask(() => {
					pending.current = null;
				});
			}
			pending.current = { value: next, basis: committed };
			onChange?.(next);
		},
		[isControlled, onChange],
	);

	return [value, set] as const;
}

export { useControllable };
