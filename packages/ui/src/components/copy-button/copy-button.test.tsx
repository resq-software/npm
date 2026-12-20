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

import * as React from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { CopyButton } from "./index";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

beforeAll(() => {
	Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
	if (root !== null) {
		const current = root;
		React.act(() => current.unmount());
	}
	container?.remove();
	root = null;
	container = null;
	vi.useRealTimers();
	Reflect.deleteProperty(navigator, "clipboard");
});

function render(element: React.ReactElement): HTMLElement {
	container = document.createElement("div");
	document.body.append(container);
	const created = createRoot(container);
	root = created;
	React.act(() => created.render(element));
	return container;
}

function stubClipboard(writeText: (text: string) => Promise<void>): void {
	Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
}

async function clickButton(host: HTMLElement): Promise<HTMLButtonElement> {
	const button = host.querySelector<HTMLButtonElement>("button");
	if (button === null) throw new Error("no button");
	await React.act(async () => {
		button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
	});
	return button;
}

describe("CopyButton", () => {
	it("is named after what it copies", () => {
		const host = render(<CopyButton label="hash" value="abc" />);

		expect(host.querySelector("button")?.getAttribute("aria-label")).toBe("Copy hash");
	});

	it("writes the value, confirms, and reports the result once", async () => {
		const writeText = vi.fn().mockResolvedValue(undefined);
		stubClipboard(writeText);
		const onCopied = vi.fn();
		const host = render(<CopyButton label="hash" onCopied={onCopied} value="abc123" />);

		const button = await clickButton(host);

		expect(writeText).toHaveBeenCalledWith("abc123");
		expect(button.getAttribute("aria-label")).toBe("Copied hash");
		expect(host.querySelector("[role='status']")?.textContent).toBe("Copied");
		expect(onCopied).toHaveBeenCalledWith("copied", "abc123");
	});

	it("goes back to idle after the confirmation window", async () => {
		vi.useFakeTimers();
		stubClipboard(vi.fn().mockResolvedValue(undefined));
		const host = render(<CopyButton resetAfterMs={500} value="x" />);

		const button = await clickButton(host);
		expect(button.getAttribute("data-state")).toBe("copied");
		React.act(() => vi.advanceTimersByTime(500));
		expect(button.getAttribute("data-state")).toBe("idle");
		expect(host.querySelector("[role='status']")?.textContent).toBe("");
	});

	it("says so when the clipboard is unavailable or refuses", async () => {
		const onCopied = vi.fn();
		const host = render(<CopyButton onCopied={onCopied} value="x" />);

		const button = await clickButton(host);
		expect(button.getAttribute("aria-label")).toBe("Copy failed");
		expect(onCopied).toHaveBeenCalledWith("failed", "x");

		stubClipboard(vi.fn().mockRejectedValue(new Error("denied")));
		await clickButton(host);
		expect(button.getAttribute("data-state")).toBe("failed");
	});

	it("does not bubble the click to ancestors", async () => {
		stubClipboard(vi.fn().mockResolvedValue(undefined));
		const parent = vi.fn();
		document.body.addEventListener("click", parent);
		const host = render(<CopyButton value="x" />);

		await clickButton(host);
		document.body.removeEventListener("click", parent);
		expect(parent).not.toHaveBeenCalled();
	});
});
