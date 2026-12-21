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
 * @fileoverview Tells which runtime the fetcher runs in: a browser page, a web
 * worker or a server. That decides where relative URLs resolve and whether a
 * redirect's target can be seen and checked.
 *
 * @module @resq-systems/http/runtime
 */

/**
 * Whether the code runs in a browser page, where `fetch` follows the page's rules.
 *
 * @internal
 */
export const isBrowser = (): boolean => globalThis.window !== undefined;

/**
 * Whether the code runs in a browser page or a worker. There a manual redirect
 * comes back opaque (status `0`, no `Location`), so it can be refused but not
 * followed.
 *
 * @internal
 */
export const hasPageContext = (): boolean =>
	isBrowser() || typeof globalThis.location !== "undefined";
