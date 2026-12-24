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
 * @fileoverview Bounds and cleans upstream response text before it goes into a
 * fetcher error. A response is untrusted and its body can be any size, so the
 * body text kept on an error (`bodyExcerpt`, `responseData.responseText`) is
 * capped, and that excerpt and any header value a message quotes get control
 * and bidirectional-override characters replaced so a response cannot forge or
 * reorder log lines. No message quotes the body. Request URLs a message embeds
 * are redacted.
 *
 * @module @resq-systems/http/error-text
 */

import { redactUrlWithPatterns } from "./observability.js";

/** Default cap, in characters, for response text kept on a fetcher error. */
export const DEFAULT_MAX_ERROR_BODY_CHARS = 2_000;

/** Characters of a `Content-Type` quoted in a parse error's message and `contentType`. */
export const MESSAGE_SNIPPET_CHARS = 200;

/**
 * C0 and C1 control characters, the Unicode line and paragraph separators, and
 * the bidirectional embedding, override and isolate controls.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: matching control characters is the point.
const UNSAFE_IN_LOGS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g;

/**
 * Returns `text` cut to at most `max` UTF-16 code units, with `...` appended
 * when anything was cut. The cut never splits a surrogate pair (it backs off one
 * unit instead), so valid text stays well-formed. `Infinity` keeps the whole text.
 */
export const capText = (text: string, max: number): string => {
	if (text.length <= max) return text;
	let end = max;
	const last = text.charCodeAt(end - 1);
	if (last >= 0xd800 && last <= 0xdbff) end--;
	return `${text.slice(0, end)}...`;
};

/**
 * Prepares upstream text for an error message: replaces each character that
 * could break or disguise a log line with a space, then caps the result.
 *
 * @param text - Untrusted response text.
 * @param max - Most characters to keep.
 * @param cut - Whether `text` is already the start of a longer body: the result
 *   then ends in `...` even when it fits within `max` (once, never twice).
 */
export const messageExcerpt = (text: string, max: number, cut = false): string => {
	const cleaned = text.replace(UNSAFE_IN_LOGS, " ");
	return cut && cleaned.length <= max ? `${cleaned}...` : capText(cleaned, max);
};

/**
 * Replaces each raw request URL in `message` with its redacted form, in order,
 * then redacts any other absolute URL it embeds. Transport errors format the
 * request URL into their message, and a custom client may echo it in its own
 * description. Pass the full URL before the wire URL (the full URL minus its
 * fragment), so a relative URL is found in either spelling: the absolute-URL
 * pattern cannot catch a relative one.
 *
 * @internal
 */
export const scrubUrls = (
	message: string,
	replacements: ReadonlyArray<readonly [raw: string, safe: string]>,
	names: ReadonlyArray<string | RegExp>,
): string =>
	replacements
		.reduce(
			(text, [raw, safe]) => (raw === "" || raw === safe ? text : text.split(raw).join(safe)),
			message,
		)
		.replace(/https?:\/\/[^\s"'<>)\]]+/gi, (candidate) => redactUrlWithPatterns(candidate, names));
