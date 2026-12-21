/**
 * Copyright 2026 ResQ Systems, Inc.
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

// Tests for HTTP observability and secret-redaction helpers.

import { Effect } from "effect";
import { Headers, UrlParams } from "effect/http";
import { describe, expect, it } from "vitest";
import {
	createHttpRedactionLayer,
	DEFAULT_REDACTED_HEADER_NAMES,
	DEFAULT_REDACTED_QUERY_PARAMS,
	httpRedactionLayer,
	redactAllUrlParams,
	redactingEveryUrlParam,
	redactUrl,
} from "../src/observability.js";

describe("redactUrl", () => {
	it("redacts sensitive query parameters and userinfo while preserving benign parameters", () => {
		const raw = "https://alice:s3cr3t@api.example.com/v1/items?api_key=sk_123&page=2&token=xyz";

		const redacted = redactUrl(raw);

		expect(redacted).toBe(
			"https://REDACTED:REDACTED@api.example.com/v1/items?api_key=REDACTED&page=2&token=REDACTED",
		);
	});

	it("redacts relative paths without failing", () => {
		const redacted = redactUrl("/api/oauth/callback?code=authcode&state=csrf&tab=overview");

		expect(redacted).toBe("/api/oauth/callback?code=REDACTED&state=REDACTED&tab=overview");
	});

	it("supports additional string and RegExp patterns", () => {
		const raw = "https://api.example.com/ws?wsTicket=abc&x_custom_secret=def&keep=yes";

		const redacted = redactUrl(raw, ["wsTicket", /custom_secret$/i]);

		expect(redacted).toBe(
			"https://api.example.com/ws?wsTicket=REDACTED&x_custom_secret=REDACTED&keep=yes",
		);
	});
});

describe("redactUrl default query-parameter patterns", () => {
	const SENSITIVE_NAMES = [
		"password",
		"PASSWORD",
		"passwd",
		"user_pwd",
		"client_secret",
		"clientSecret",
		"authorization",
		"Authorization",
		"auth",
		"oauth_verifier",
		"jwt",
		"id_jwt",
		"x-api-key",
		"X-API-KEY",
		"api-key",
		"apiKey",
		"userKey",
		"licenseKey",
		"signingKey",
		"myKey",
		"api_key",
		"apikey",
		"access_token",
		"refreshToken",
		"credential",
		"X-Amz-Credential",
		"session",
		"sessionid",
		"bearer",
		"signature",
		"private_key",
		"key",
		"Key",
		"sig",
		"code",
		"sid",
		"otp",
		"state",
	];

	for (const name of SENSITIVE_NAMES) {
		it(`redacts ?${name}=`, () => {
			expect(redactUrl(`https://api.example.com/x?${name}=hunter2&page=1`)).toBe(
				`https://api.example.com/x?${name}=REDACTED&page=1`,
			);
		});
	}

	for (const name of ["page", "sort", "q", "limit", "offset", "filter", "lang"]) {
		it(`keeps harmless ?${name}= visible`, () => {
			expect(redactUrl(`https://api.example.com/x?${name}=value`)).toBe(
				`https://api.example.com/x?${name}=value`,
			);
		});
	}

	it("redacts percent-encoded names", () => {
		expect(redactUrl("https://api.example.com/x?client%5Fsecret=abc&page=1")).toBe(
			"https://api.example.com/x?client%5Fsecret=REDACTED&page=1",
		);
	});

	it("matches caller-supplied strings exactly and case-insensitively, and RegExps by test", () => {
		const raw = "https://api.example.com/ws?WsTicket=a&wsticketx=b&hello_x=c&keep=1";
		expect(redactUrl(raw, ["wsticket", /^hello_/])).toBe(
			"https://api.example.com/ws?WsTicket=REDACTED&wsticketx=b&hello_x=REDACTED&keep=1",
		);
	});
});

describe("redactUrl URL fragments", () => {
	it("redacts OAuth implicit-flow fragment parameters using the default rules", () => {
		const raw =
			"https://app.example.com/cb#access_token=eyJabc.def.ghi&token_type=bearer&expires_in=3600";
		expect(redactUrl(raw)).toBe(
			"https://app.example.com/cb#access_token=REDACTED&token_type=REDACTED&expires_in=3600",
		);
	});

	it("redacts both the query and the fragment", () => {
		expect(redactUrl("https://app.example.com/cb?code=abc&page=2#id_token=xyz&foo=bar")).toBe(
			"https://app.example.com/cb?code=REDACTED&page=2#id_token=REDACTED&foo=bar",
		);
	});

	it("redacts query-style parameters inside a hash-routed fragment", () => {
		expect(redactUrl("https://app.example.com/#/login?token=abc&tab=1")).toBe(
			"https://app.example.com/#/login?token=REDACTED&tab=1",
		);
	});

	it("applies caller-supplied patterns to the fragment", () => {
		expect(redactUrl("https://app.example.com/cb#ticket=abc&x=1", ["ticket"])).toBe(
			"https://app.example.com/cb#ticket=REDACTED&x=1",
		);
	});

	it("leaves a plain anchor untouched", () => {
		expect(redactUrl("https://app.example.com/docs#section")).toBe(
			"https://app.example.com/docs#section",
		);
		expect(redactUrl("https://app.example.com/docs?page=1#section-2")).toBe(
			"https://app.example.com/docs?page=1#section-2",
		);
	});

	it("redacts every fragment value with redactAllUrlParams, keeping anchors", () => {
		expect(redactAllUrlParams("https://app.example.com/cb?a=1#custom=secret&n=2")).toBe(
			"https://app.example.com/cb?a=REDACTED#custom=REDACTED&n=REDACTED",
		);
		expect(redactAllUrlParams("https://app.example.com/docs#section")).toBe(
			"https://app.example.com/docs#section",
		);
	});

	it("redacts a fragment on a URL with no query string", () => {
		expect(redactAllUrlParams("/cb#a=1")).toBe("/cb#a=REDACTED");
	});
});

describe("redactAllUrlParams", () => {
	it("redacts every query parameter regardless of name", () => {
		const raw = "https://hooks.example.com/notify?foo=bar&baz=qux";

		const redacted = redactAllUrlParams(raw);

		expect(redacted).toBe("https://hooks.example.com/notify?foo=REDACTED&baz=REDACTED");
	});
});

describe("httpRedactionLayer & createHttpRedactionLayer", () => {
	it("preserves Effect built-in header and query defaults while adding workspace defaults", async () => {
		const program = Effect.gen(function* () {
			const headers = yield* Headers.CurrentRedactedNames;
			const queryParams = yield* UrlParams.CurrentRedactedNames;
			return { headers, queryParams };
		});

		const result = await Effect.runPromise(Effect.provide(program, httpRedactionLayer));

		// Built-in Effect defaults remain intact.
		expect(result.headers).toContain("authorization");
		expect(result.headers).toContain("cookie");
		expect(result.queryParams).toContain("X-Amz-Signature");
		// Package defaults are added.
		expect(result.headers).toContain("dpop");
		expect(UrlParams.isRedactedName("api_key", result.queryParams)).toBe(true);
		expect(UrlParams.isRedactedName("Client-Secret", result.queryParams)).toBe(true);
		expect(UrlParams.isRedactedName("page", result.queryParams)).toBe(false);
		expect(DEFAULT_REDACTED_HEADER_NAMES.length).toBeGreaterThan(0);
		expect(DEFAULT_REDACTED_QUERY_PARAMS.length).toBeGreaterThan(0);
	});

	it("appends caller-supplied header and query patterns", async () => {
		const customLayer = createHttpRedactionLayer({
			headers: ["x-session-secret"],
			queryParams: ["wsTicket"],
		});

		const program = Effect.gen(function* () {
			const headers = yield* Headers.CurrentRedactedNames;
			const queryParams = yield* UrlParams.CurrentRedactedNames;
			return {
				headers,
				queryParams,
				redacted: UrlParams.redactUrl("https://api.example.com/ws?wsTicket=secret&ok=1"),
			};
		});

		const result = await Effect.runPromise(Effect.provide(program, customLayer));

		expect(result.headers).toContain("x-session-secret");
		expect(result.queryParams).toContain("wsTicket");
		expect(result.redacted).toBe("https://api.example.com/ws?wsTicket=REDACTED&ok=1");
	});
});

describe("redactingEveryUrlParam", () => {
	it("redacts all query parameters inside the scoped Effect fiber", async () => {
		const program = redactingEveryUrlParam(
			Effect.sync(() => UrlParams.redactUrl("https://api.example.com/hook?anything=secret&n=1")),
		);

		const result = await Effect.runPromise(program);

		expect(result).toBe("https://api.example.com/hook?anything=REDACTED&n=REDACTED");
	});
});
