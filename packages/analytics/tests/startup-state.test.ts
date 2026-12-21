/**
 *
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
 *
 */

/**
 * @fileoverview Provider start-up state model: every configured provider ends up
 * started exactly once after a grant, a failed GA4 start-up is reported without
 * blocking PostHog, and buffered replays are isolated, snapshotted and cancelled
 * by reset() / consent withdrawal.
 */

import { unsafeBrand } from "@resq-systems/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AnalyticsConfig, ConsentStore, Ga4MeasurementId } from "../src/index";

const GA4_ID = unsafeBrand<"Ga4MeasurementId", string>("G-TEST1234") as Ga4MeasurementId;

const posthogModule = vi.hoisted(() => ({
	client: {
		init: vi.fn(),
		capture: vi.fn(),
		identify: vi.fn(),
		reset: vi.fn(),
		opt_out_capturing: vi.fn(),
		opt_in_capturing: vi.fn(),
	},
}));

type GtagFn = (...args: unknown[]) => void;

interface FakeWindow {
	dataLayer?: unknown[];
	gtag?: GtagFn;
	[key: string]: unknown;
}

const installBrowser = (win: FakeWindow = {}) => {
	const scripts: unknown[] = [];
	(globalThis as { window?: unknown }).window = win;
	(globalThis as { document?: unknown }).document = {
		head: { appendChild: (el: unknown) => scripts.push(el) },
		querySelector: () => null,
		createElement: () => ({ dataset: {}, src: "" }),
		cookie: "",
	};
	return { win, scripts };
};

const memoryStore = (initial: "granted" | "denied" | null = "granted"): ConsentStore => {
	let state = initial;
	return {
		read: () => state ?? "unset",
		write: (decision) => {
			state = decision;
		},
	};
};

/** A fresh package whose posthog-js import stays open until `release()`. */
const freshAnalytics = async (gated: boolean) => {
	let release: () => void = () => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	vi.resetModules();
	vi.doMock("posthog-js", async () => {
		if (gated) await gate;
		return { default: posthogModule.client };
	});
	const mod = await import("../src/index");
	return { ...mod, release };
};

const ticks = async (n: number): Promise<void> => {
	for (let i = 0; i < n; i++) await Promise.resolve();
};

const GA4_ONLY: AnalyticsConfig = { ga4: { measurementId: GA4_ID } };
const BOTH: AnalyticsConfig = { posthog: { key: "phc_test" }, ga4: { measurementId: GA4_ID } };

const verbs = (win: FakeWindow): unknown[] =>
	(win.dataLayer ?? []).map((c) => Array.from(c as ArrayLike<unknown>)[0]);

beforeEach(() => {
	vi.clearAllMocks();
	posthogModule.client.capture.mockReset();
	posthogModule.client.identify.mockReset();
});

afterEach(() => {
	delete (globalThis as { window?: unknown }).window;
	delete (globalThis as { document?: unknown }).document;
});

describe("GA4 start-up failure", () => {
	it("rejects init when the page's gtag throws during GA4 bootstrap", async () => {
		installBrowser({
			gtag: (...args: unknown[]) => {
				if (args[0] === "config") throw new Error("gtag exploded");
			},
		});
		const { Analytics } = await freshAnalytics(false);
		const a = new Analytics({ consentStore: memoryStore() });
		await expect(a.init(GA4_ONLY)).rejects.toThrow("gtag exploded");
	});

	it("still starts PostHog when GA4 start-up fails, and still reports the GA4 failure", async () => {
		installBrowser({
			gtag: (...args: unknown[]) => {
				if (args[0] === "config") throw new Error("gtag exploded");
			},
		});
		const { Analytics } = await freshAnalytics(false);
		const a = new Analytics({ consentStore: memoryStore() });
		await expect(a.init(BOTH)).rejects.toThrow("gtag exploded");
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
		expect(a.posthog).not.toBeNull();
	});
});

describe("consent deny and re-grant while booting", () => {
	it.each([0, 1, 2, 3, 4, 5, 6, 8, 12])(
		"starts every provider exactly once when consent flips after %i ticks of a held import",
		async (n) => {
			const { win, scripts } = installBrowser();
			const { Analytics, release } = await freshAnalytics(true);
			const a = new Analytics({ consentStore: memoryStore() });
			const booting = a.init(BOTH);
			a.denyConsent();
			await ticks(2); // GA4 observed the denial and stood down
			release();
			await ticks(n);
			const regrant = a.grantConsent();
			await Promise.all([booting, regrant]);
			await a.grantConsent();

			expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
			expect(a.posthog).not.toBeNull();
			expect(scripts).toHaveLength(1);
			expect(verbs(win).filter((v) => v === "js")).toHaveLength(1);
			expect(verbs(win).filter((v) => v === "config")).toHaveLength(1);
		},
	);

	it("does not send a GA4 event ahead of js/config after a re-grant mid-boot", async () => {
		const { win } = installBrowser();
		const { Analytics, release } = await freshAnalytics(true);
		const a = new Analytics({ consentStore: memoryStore() });
		const booting = a.init(BOTH);
		a.denyConsent();
		await ticks(2);
		void a.grantConsent();
		a.track("early");
		release();
		await booting;
		const order = verbs(win);
		expect(order.indexOf("event")).toBeGreaterThan(order.indexOf("config"));
	});
});

describe("independent provider restart after a re-grant", () => {
	it("restarts GA4 and flushes its buffered events while the PostHog import is still pending", async () => {
		const seen: unknown[][] = [];
		const { scripts } = installBrowser({ gtag: (...args: unknown[]) => void seen.push(args) });
		const { Analytics, release } = await freshAnalytics(true);
		const a = new Analytics({ consentStore: memoryStore() });
		const booting = a.init(BOTH);
		a.denyConsent();
		await ticks(2); // GA4 observed the denial and stood down
		const regrant = a.grantConsent();
		a.track("after-regrant");
		await ticks(6);
		// The PostHog import has not settled, yet GA4 must already be running.
		expect(posthogModule.client.init).not.toHaveBeenCalled();
		expect(scripts).toHaveLength(1);
		expect(seen.map((c) => c[0]).filter((v) => v !== "consent")).toEqual(["js", "config", "event"]);
		expect(seen.find((c) => c[0] === "event")?.[1]).toBe("after-regrant");
		release();
		await Promise.all([booting, regrant]);
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
		expect(scripts).toHaveLength(1);
		expect(seen.filter((c) => c[0] === "config")).toHaveLength(1);
	});

	it("restarts both providers after a denial that settled both of them", async () => {
		const seen: unknown[][] = [];
		const { scripts } = installBrowser({ gtag: (...args: unknown[]) => void seen.push(args) });
		const { Analytics, release } = await freshAnalytics(true);
		const a = new Analytics({ consentStore: memoryStore() });
		const booting = a.init(BOTH);
		a.denyConsent();
		await ticks(2);
		release();
		await ticks(6); // PostHog stood down as well
		expect(posthogModule.client.init).not.toHaveBeenCalled();
		const regrant = a.grantConsent();
		a.track("late");
		await Promise.all([booting, regrant]);
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
		expect(posthogModule.client.capture).toHaveBeenCalledWith("late", undefined);
		expect(scripts).toHaveLength(1);
		expect(seen.filter((c) => c[0] === "config")).toHaveLength(1);
	});

	it("does not leave a restarted GA4 failure unhandled while the PostHog import is pending", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => void unhandled.push(reason);
		process.on("unhandledRejection", onUnhandled);
		try {
			installBrowser({
				gtag: (...args: unknown[]) => {
					if (args[0] === "config") throw new Error("gtag exploded");
				},
			});
			const { Analytics, release } = await freshAnalytics(true);
			const a = new Analytics({ consentStore: memoryStore() });
			const booting = a.init(BOTH);
			booting.catch(() => undefined);
			a.denyConsent();
			await ticks(2);
			const regrant = a.grantConsent();
			regrant.catch(() => undefined);
			await ticks(6);
			// Let the runtime flush any unhandled-rejection report.
			await new Promise<void>((resolve) => setTimeout(resolve, 0));
			expect(unhandled).toEqual([]);
			release();
			await expect(regrant).rejects.toThrow("gtag exploded");
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});
});

describe("buffered replay", () => {
	it("keeps replaying GA4 operations after one of them throws", async () => {
		const seen: unknown[][] = [];
		const { win } = installBrowser({
			gtag: (...args: unknown[]) => {
				seen.push(args);
				if (args[0] === "event" && args[1] === "bad") throw new Error("boom");
			},
		});
		const { Analytics } = await freshAnalytics(false);
		const a = new Analytics({ consentStore: memoryStore() });
		const booting = a.init(GA4_ONLY);
		a.track("bad");
		a.track("good");
		await expect(booting).resolves.toBeUndefined();
		expect(seen.filter((c) => c[0] === "event").map((c) => c[1])).toEqual(["bad", "good"]);
		expect(win.gtag).toBeDefined();
	});

	it("stops the GA4 replay when an earlier operation resets the instance", async () => {
		const seen: unknown[][] = [];
		let instance: { reset(): void } | undefined;
		installBrowser({
			gtag: (...args: unknown[]) => {
				seen.push(args);
				if (args[0] === "event" && args[1] === "first") instance?.reset();
			},
		});
		const { Analytics } = await freshAnalytics(false);
		const a = new Analytics({ consentStore: memoryStore() });
		instance = a;
		const booting = a.init(GA4_ONLY);
		a.track("first");
		a.identify("old-user");
		await booting;
		const sentOldUser = seen.some(
			(c) =>
				c[0] === "config" && (c[2] as { user_id?: unknown } | undefined)?.user_id === "old-user",
		);
		expect(sentOldUser).toBe(false);
	});

	it("stops the PostHog replay when an earlier operation resets the instance", async () => {
		const { Analytics, release } = await freshAnalytics(true);
		installBrowser();
		const a = new Analytics({ consentStore: memoryStore() });
		posthogModule.client.capture.mockImplementation(() => a.reset());
		const booting = a.init({ posthog: { key: "phc_test" } });
		a.track("first");
		a.identify("old-user");
		release();
		await booting;
		expect(posthogModule.client.identify).not.toHaveBeenCalled();
	});

	it("stops the PostHog replay when an earlier operation withdraws consent", async () => {
		const { Analytics, release } = await freshAnalytics(true);
		installBrowser();
		const a = new Analytics({ consentStore: memoryStore() });
		posthogModule.client.capture.mockImplementation(() => a.denyConsent());
		const booting = a.init({ posthog: { key: "phc_test" } });
		a.track("first");
		a.track("second");
		release();
		await booting;
		expect(posthogModule.client.capture).toHaveBeenCalledTimes(1);
	});
});

describe("GA4 parameter snapshotting", () => {
	it("sends the event parameters as submitted, not as later mutated", async () => {
		const seen: unknown[][] = [];
		installBrowser({ gtag: (...args: unknown[]) => void seen.push(args) });
		const { Analytics } = await freshAnalytics(false);
		const a = new Analytics({ consentStore: memoryStore() });
		const booting = a.init(GA4_ONLY);
		const props = { n: 1 };
		a.track("e", props);
		props.n = 2;
		await booting;
		expect(seen.find((c) => c[0] === "event")?.[2]).toEqual({ n: 1 });
	});

	it("sends identify traits as submitted, not as later mutated", async () => {
		const seen: unknown[][] = [];
		installBrowser({ gtag: (...args: unknown[]) => void seen.push(args) });
		const { Analytics } = await freshAnalytics(false);
		const a = new Analytics({ consentStore: memoryStore() });
		const booting = a.init(GA4_ONLY);
		const traits = { plan: "free" };
		a.identify("u1", traits);
		traits.plan = "paid";
		await booting;
		expect(seen.find((c) => c[0] === "set")?.[2]).toEqual({ plan: "free" });
	});
});
