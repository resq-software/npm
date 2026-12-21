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

import { describe, expect, it } from "vitest";
import { assertOutboundUrl, classifyAddress } from "../src/controls/address.js";
import { isAllowedOrigin, normalizeOrigin } from "../src/controls/origin.js";

describe("AD-1: IPv6 outside global unicast is not public", () => {
	it.each([
		"[::7f00:1]",
		"[::192.168.0.1]",
		"[::ffff:0:127.0.0.1]",
		"[::2]",
		"[fec0::1]",
		"[4000::1]",
		"[::ffff:0:a00:1]",
	])("refuses %s even with allowPublicHosts", (host) => {
		expect(classifyAddress(host)).not.toBe("public");
		const verdict = assertOutboundUrl(`https://${host}/`, { allowPublicHosts: true });
		expect(verdict.allowed).toBe(false);
	});

	it("still treats real global unicast as public", () => {
		expect(classifyAddress("2606:4700:4700::1111")).toBe("public");
		expect(classifyAddress("::ffff:8.8.8.8")).toBe("public");
		expect(classifyAddress("3000::1")).toBe("public");
	});
});

describe("AD-2: dotted IPv4 tail after '::'", () => {
	it.each([
		["fe80::1.2.3.4", "link_local"],
		["fe80::127.0.0.1", "link_local"],
		["[fe80::127.0.0.1]", "link_local"],
		["64:ff9b::127.0.0.1", "nat64"],
		["2002::1.2.3.4", "six_to_four"],
		["::127.0.0.1", "reserved"],
		["::ffff:127.0.0.1", "loopback"],
		["0:0:0:0:0:ffff:10.0.0.1", "private"],
		["1:2:3:4:5:6:1.2.3.4", "reserved"],
	] as const)("classifies %s as %s", (host, expected) => {
		expect(classifyAddress(host)).toBe(expected);
	});

	it.each([":1.2.3.4", ":::1.2.3.4", "1:2:3:4:5:6:7:1.2.3.4", "fe80::1.2.3"])(
		"rejects malformed %s",
		(host) => {
			expect(classifyAddress(host)).toBeNull();
		},
	);
});

describe("AD-3: numeric opaque hosts under non-special schemes", () => {
	const policy = { allowedProtocols: ["foo:"], allowPublicHosts: true } as const;

	it.each([
		"foo://0x7f.1/",
		"foo://2130706433/",
		"foo://0177.1/",
		"foo://127.1/",
		"foo://1.2.3.0x4/",
	])("refuses %s", (url) => {
		expect(assertOutboundUrl(url, policy).allowed).toBe(false);
	});

	it("refuses even when the numeric host is on allowedHosts", () => {
		expect(
			assertOutboundUrl("foo://2130706433/", { ...policy, allowedHosts: ["2130706433"] }).allowed,
		).toBe(false);
	});

	it("still allows ordinary names, including digit-leading labels", () => {
		expect(assertOutboundUrl("foo://example.com/", policy).allowed).toBe(true);
		expect(assertOutboundUrl("foo://1password.com/", policy).allowed).toBe(true);
		expect(assertOutboundUrl("https://example.com/", { allowPublicHosts: true }).allowed).toBe(
			true,
		);
	});
});

describe("G3-2: empty query and fragment", () => {
	it.each(["https://a.com?", "https://a.com#", "https://a.com/?", "https://a.com?#"])(
		"normalizeOrigin refuses %s",
		(value) => {
			expect(normalizeOrigin(value)).toBeNull();
			expect(isAllowedOrigin(value, ["https://a.com"])).toBe(false);
		},
	);

	it("still accepts a clean origin", () => {
		expect(normalizeOrigin("https://a.com")).toBe("https://a.com");
	});
});

describe("G3-3: subdomain grants require well-formed labels", () => {
	const opts = { allowSubdomainsOf: ["https://a.com"] } as const;

	it.each(["https://x..a.com", "https://..a.com", "https://x.y..a.com"])("rejects %s", (value) => {
		expect(isAllowedOrigin(value, [], opts)).toBe(false);
	});

	it("still admits real subdomains", () => {
		expect(isAllowedOrigin("https://x.a.com", [], opts)).toBe(true);
		expect(isAllowedOrigin("https://x.y.a.com", [], opts)).toBe(true);
	});
});
