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
import { assertUploadType, detectFileSignature } from "../src/controls/index.js";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("UP-1: mp4 box size is pinned", () => {
	it("refuses markup carrying both ftyp and a brand", () => {
		const payload = utf8("<!--ftypisom--><script>alert(1)</script>");
		expect(detectFileSignature(payload)).not.toBe("mp4");
		expect(
			assertUploadType({
				declaredType: "video/mp4",
				filename: "clip.mp4",
				headBytes: payload,
				allow: ["mp4"],
			}).ok,
		).toBe(false);
	});

	it("still accepts a real ftyp box and rejects an implausible size", () => {
		const box = (size: number[]): Uint8Array =>
			Uint8Array.from([...size, 0x66, 0x74, 0x79, 0x70, ...utf8("isom")]);
		expect(detectFileSignature(box([0, 0, 0, 0x18]))).toBe("mp4");
		expect(detectFileSignature(box([0, 0, 0, 0x04]))).not.toBe("mp4");
		expect(detectFileSignature(box([0, 1, 0, 0x20]))).not.toBe("mp4");
	});
});

describe("UP-2: SVG root detection", () => {
	const svgBody = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>';
	const cases: Record<string, string> = {
		doctype: `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">${svgBody}`,
		doctypeSubset: `<!DOCTYPE svg [<!ENTITY a ">">]>${svgBody}`,
		prefixed: '<s:svg xmlns:s="http://www.w3.org/2000/svg"/>',
		commentWithGt: `<!-- a > b -->${svgBody}`,
		manySpaces: `${" ".repeat(65)}${svgBody}`,
		nineComments: `${"<!--x-->".repeat(9)}${svgBody}`,
		longProlog: `<?xml version="1.0" encoding="UTF-8" ${"x".repeat(100)}?>${svgBody}`,
	};
	for (const [name, text] of Object.entries(cases)) {
		it(`classifies ${name} as svg`, () => {
			expect(detectFileSignature(utf8(text))).toBe("svg");
		});
	}

	it("no longer lets a script-bearing SVG through a text-only endpoint", () => {
		expect(
			assertUploadType({
				declaredType: "text/plain",
				filename: "a.txt",
				headBytes: utf8(cases.doctype ?? ""),
				allow: ["text"],
			}).ok,
		).toBe(false);
	});

	it("accepts a DOCTYPE'd SVG on an svg endpoint", () => {
		expect(
			assertUploadType({
				declaredType: "image/svg+xml",
				filename: "a.svg",
				headBytes: utf8(cases.doctype ?? ""),
				allow: ["svg"],
			}),
		).toEqual({ ok: true, type: "svg" });
	});

	it("fails closed when a truncated window ends inside the prolog", () => {
		const head = utf8(`<!--${"x".repeat(400)}-->${svgBody}`);
		expect(detectFileSignature(head)).toBeNull();
	});

	it("fails closed when the prolog alone exceeds the sniff window", () => {
		const head = utf8(`<?xml version="1.0" ${"x".repeat(600)}?>${svgBody}`);
		expect(detectFileSignature(head)).toBeNull();
	});

	it("keeps ordinary text and non-svg markup as text", () => {
		expect(detectFileSignature(utf8("<html><svg></svg></html>"))).toBe("text");
		expect(detectFileSignature(utf8("<!-- unterminated"))).toBe("text");
		expect(detectFileSignature(utf8("<svgfoo>"))).toBe("text");
		expect(detectFileSignature(utf8("hello <svg>"))).toBe("text");
	});
});

describe("UP-3: short magic numbers need more than a prefix", () => {
	it("refuses markup polyglots behind BM, GIF8 and %PDF-", () => {
		expect(detectFileSignature(utf8("BM<script>alert(1)</script>"))).not.toBe("bmp");
		expect(detectFileSignature(utf8("GIF8<svg onload=1>"))).not.toBe("gif");
		expect(detectFileSignature(utf8("%PDF-<script>alert(1)</script>"))).not.toBe("pdf");
	});

	it("still accepts genuine headers", () => {
		const bmp = new Uint8Array(30);
		bmp.set([0x42, 0x4d], 0);
		bmp.set([40, 0, 0, 0], 14);
		expect(detectFileSignature(bmp)).toBe("bmp");
		expect(detectFileSignature(utf8("GIF87a\u0001\u0000"))).toBe("gif");
		expect(detectFileSignature(utf8("GIF89a\u0001\u0000"))).toBe("gif");
		expect(detectFileSignature(utf8("%PDF-1.7\n"))).toBe("pdf");
		expect(detectFileSignature(utf8("%PDF-2.0\n"))).toBe("pdf");
	});
});

describe("UP-2 follow-ups: window-edge and DOCTYPE subset bypasses", () => {
	const textOnly = (payload: Uint8Array) =>
		assertUploadType({
			declaredType: "text/plain",
			filename: "a.txt",
			headBytes: payload,
			allow: ["text"],
		}).ok;

	it("does not let a long whitespace run hide an svg root", () => {
		for (const n of [256, 300]) {
			const payload = utf8(`${" ".repeat(n)}<svg onload="x"/>`);
			expect(detectFileSignature(payload)).not.toBe("text");
			expect(textOnly(payload)).toBe(false);
		}
	});

	it("keeps short whitespace-only input as text", () => {
		expect(detectFileSignature(utf8("   \n  "))).toBe("text");
	});

	it("classifies an svg that follows a DOCTYPE subset comment containing ] and >", () => {
		const payload = utf8('<!DOCTYPE svg [<!-- ] > -->]><svg onload="x"/>');
		expect(detectFileSignature(payload)).toBe("svg");
		expect(textOnly(payload)).toBe(false);
	});

	it("classifies an svg that follows a DOCTYPE subset processing instruction", () => {
		const payload = utf8('<!DOCTYPE svg [<?x ] > ?>]><svg onload="x"/>');
		expect(detectFileSignature(payload)).toBe("svg");
		expect(textOnly(payload)).toBe(false);
	});

	it("fails closed when the window cuts the root tag name", () => {
		// 253 spaces plus "<sv" fills the 256-byte window; the rest of the file follows.
		const payload = utf8(`${" ".repeat(253)}<svg onload="x"/>`);
		expect(detectFileSignature(payload)).toBeNull();
		expect(textOnly(payload)).toBe(false);
	});
});
