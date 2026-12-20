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
	const latest = React.useRef(value);
	latest.current = value;

	const set = React.useCallback(
		(updater: T | ((previous: T) => T)) => {
			const next = resolveUpdater(updater, latest.current);
			latest.current = next;
			if (!isControlled) setInner(next);
			onChange?.(next);
		},
		[isControlled, onChange],
	);

	return [value, set] as const;
}

export { useControllable };
