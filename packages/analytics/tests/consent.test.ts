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

import { unsafeBrand } from "@resq-systems/types";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	Analytics,
	type AnalyticsConfig,
	CONSENT_STORAGE_KEY,
	type ConsentState,
	MAX_BUFFERED_EVENTS,
	type Ga4MeasurementId,
	localStorageConsentStore,
} from "../src/index";

// `posthog-js` is only ever reached through the dynamic import in Analytics.
// Counting factory runs tells us whether the SDK was loaded at all.
const posthogModule = vi.hoisted(() => ({
	loads: 0,
	client: {
		init: vi.fn(),
		capture: vi.fn(),
		identify: vi.fn(),
		reset: vi.fn(),
		opt_out_capturing: vi.fn(),
		opt_in_capturing: vi.fn(),
	},
}));

vi.mock("posthog-js", () => {
	posthogModule.loads += 1;
	return { default: posthogModule.client };
});

const GA4_ID = unsafeBrand<"Ga4MeasurementId", string>("G-TEST1234") as Ga4MeasurementId;
const CONFIG: AnalyticsConfig = {
	posthog: { key: "phc_test" },
	ga4: { measurementId: GA4_ID },
};

interface FakeBrowser {
	window: Record<string, unknown> & { dataLayer?: unknown[] };
	scripts: { src: string }[];
	storage: Map<string, string>;
	cookies: Map<string, string>;
}

/**
 * Install a minimal `window` / `document` pair that records every script the
 * package injects and every value it stores. Nothing here can reach a network.
 */
const installBrowser = (stored?: ConsentState): FakeBrowser => {
	const storage = new Map<string, string>();
	if (stored && stored !== "unset") storage.set(CONSENT_STORAGE_KEY, stored);
	const cookies = new Map<string, string>();
	const scripts: { src: string }[] = [];
	const win: FakeBrowser["window"] = {
		localStorage: {
			getItem: (key: string) => storage.get(key) ?? null,
			setItem: (key: string, value: string) => storage.set(key, value),
		},
	};
	const doc = {
		head: { appendChild: (el: { src: string }) => scripts.push(el) },
		querySelector: () => null,
		createElement: () => ({ dataset: {}, src: "" }),
		get cookie(): string {
			return [...cookies].map(([k, v]) => `${k}=${v}`).join("; ");
		},
		set cookie(value: string) {
			const [pair = ""] = value.split(";");
			const [name = "", val = ""] = pair.split("=");
			if (/max-age=0/i.test(value)) cookies.delete(name.trim());
			else cookies.set(name.trim(), val);
		},
	};
	(globalThis as { window?: unknown }).window = win;
	(globalThis as { document?: unknown }).document = doc;
	return { window: win, scripts, storage, cookies };
};

/** Every observable sign that a tracker was loaded or fed. */
const trackerActivity = (browser: FakeBrowser) => ({
	sdkImported: posthogModule.loads > 0,
	posthogInit: posthogModule.client.init.mock.calls.length,
	posthogCaptures: posthogModule.client.capture.mock.calls.length,
	scripts: browser.scripts.map((s) => s.src),
	dataLayer: browser.window.dataLayer?.length ?? 0,
});

const NOTHING_LOADED = {
	sdkImported: false,
	posthogInit: 0,
	posthogCaptures: 0,
	scripts: [],
	dataLayer: 0,
};

beforeEach(() => {
	vi.resetModules();
	vi.clearAllMocks();
	posthogModule.loads = 0;
});

afterEach(() => {
	delete (globalThis as { window?: unknown }).window;
	delete (globalThis as { document?: unknown }).document;
});

/**
 * Re-register the `posthog-js` mock with a factory that can be held open (an
 * import "in flight") or made to fail (a chunk load error), then load a fresh
 * copy of the package so its dynamic import sees that factory.
 */
const freshAnalytics = async (
	behaviour: { gate?: Promise<void>; failure?: Error } = {},
): Promise<typeof import("../src/index")> => {
	vi.resetModules();
	vi.doMock("posthog-js", async () => {
		posthogModule.loads += 1;
		if (behaviour.gate) await behaviour.gate;
		if (behaviour.failure) throw behaviour.failure;
		return { default: posthogModule.client };
	});
	return import("../src/index");
};

describe("analytics consent", () => {
	it("loads no tracker before the visitor accepts", async () => {
		const browser = installBrowser();
		const a = new Analytics();

		await a.init(CONFIG);
		a.pageview();
		a.track("cta_clicked", { id: "hero" });
		a.identify("user-1", { plan: "civilian" });

		expect(a.consent).toBe("unset");
		expect(trackerActivity(browser)).toEqual(NOTHING_LOADED);
	});

	it("keeps every provider unloaded after a decline, including on the next visit", async () => {
		const browser = installBrowser();
		const first = new Analytics();
		await first.init(CONFIG);
		first.denyConsent();
		first.track("cta_clicked");

		expect(browser.storage.get(CONSENT_STORAGE_KEY)).toBe("denied");

		const nextVisit = new Analytics();
		await nextVisit.init(CONFIG);
		nextVisit.pageview();

		expect(nextVisit.consent).toBe("denied");
		expect(trackerActivity(browser)).toEqual(NOTHING_LOADED);
	});

	it("boots PostHog and GA4 once the visitor accepts, with ad signals off", async () => {
		const browser = installBrowser();
		const a = new Analytics();
		await a.init(CONFIG);
		expect(trackerActivity(browser)).toEqual(NOTHING_LOADED);

		await a.grantConsent();

		expect(browser.storage.get(CONSENT_STORAGE_KEY)).toBe("granted");
		expect(posthogModule.client.init).toHaveBeenCalledWith(
			"phc_test",
			expect.objectContaining({ api_host: "https://us.i.posthog.com" }),
		);
		expect(browser.scripts).toEqual([
			expect.objectContaining({
				src: "https://www.googletagmanager.com/gtag/js?id=G-TEST1234",
			}),
		]);
		// Consent Mode defaults are queued before gtag.js configures the stream, as
		// an `arguments` object: gtag.js ignores a plain array.
		const first = browser.window.dataLayer?.[0];
		expect(Object.prototype.toString.call(first)).toBe("[object Arguments]");
		expect(Array.from(first as ArrayLike<unknown>)).toEqual([
			"consent",
			"default",
			{
				ad_storage: "denied",
				ad_user_data: "denied",
				ad_personalization: "denied",
				analytics_storage: "granted",
			},
		]);

		a.track("cta_clicked", { id: "hero" });
		expect(posthogModule.client.capture).toHaveBeenCalledWith("cta_clicked", { id: "hero" });
	});

	it("boots on init when an earlier acceptance is stored", async () => {
		const browser = installBrowser("granted");
		const a = new Analytics();

		await a.init(CONFIG);

		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
		expect(browser.scripts).toHaveLength(1);
	});

	it("switches loaded providers off when the visitor withdraws", async () => {
		const browser = installBrowser("granted");
		browser.cookies.set("_ga", "GA1.1.123");
		browser.cookies.set("_ga_TEST1234", "GS1.1.456");
		browser.cookies.set("theme", "dark");
		const a = new Analytics();
		await a.init(CONFIG);

		a.denyConsent();
		a.track("after_withdrawal");

		expect(browser.storage.get(CONSENT_STORAGE_KEY)).toBe("denied");
		expect(posthogModule.client.opt_out_capturing).toHaveBeenCalledTimes(1);
		expect(posthogModule.client.capture).not.toHaveBeenCalled();
		expect(browser.window["ga-disable-G-TEST1234"]).toBe(true);
		expect([...browser.cookies.keys()]).toEqual(["theme"]);
	});

	it("re-enables providers when the visitor accepts again on the same page", async () => {
		const browser = installBrowser("granted");
		const a = new Analytics();
		await a.init(CONFIG);
		a.denyConsent();

		await a.grantConsent();

		expect(posthogModule.client.opt_in_capturing).toHaveBeenCalledTimes(1);
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
		expect(browser.window["ga-disable-G-TEST1234"]).toBe(false);
	});

	it("never initialises PostHog when the visitor declines while the SDK is loading", async () => {
		const browser = installBrowser();
		const a = new Analytics();
		await a.init(CONFIG);

		const booting = a.grantConsent();
		a.denyConsent();
		await booting;

		expect(posthogModule.client.init).not.toHaveBeenCalled();
		expect(browser.scripts).toEqual([]);
	});

	it("leaves no PostHog client or GA4 effects when reset() lands while the SDK is loading", async () => {
		const browser = installBrowser("granted");
		const a = new Analytics();

		const booting = a.init(CONFIG);
		a.reset();
		await booting;

		expect(a.config).toBeNull();
		expect(a.posthog).toBeNull();
		expect(posthogModule.client.init).not.toHaveBeenCalled();
		expect(browser.scripts).toEqual([]);
		expect(browser.window.dataLayer ?? []).toEqual([]);
	});

	it("boots exactly once after a reset() that interrupted an earlier boot", async () => {
		const browser = installBrowser("granted");
		const a = new Analytics();

		const stale = a.init(CONFIG);
		a.reset();
		// Let the cancelled boot settle first: vitest hands a second same-tick
		// dynamic import of a mocked module the real one, even when pre-warmed.
		await stale;
		await a.init(CONFIG);

		expect(a.config).toBe(CONFIG);
		expect(a.posthog).not.toBeNull();
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
		expect(browser.scripts).toHaveLength(1);
	});

	it("starts GA4 exactly once when a new boot overlaps a stale one after reset()", async () => {
		const browser = installBrowser("granted");
		const a = new Analytics();
		const ga4Only: AnalyticsConfig = { ga4: { measurementId: GA4_ID } };

		// GA4 has no SDK import to hold open, so the stale boot is suspended at
		// its start-up yield while a second boot begins.
		const stale = a.init(ga4Only);
		a.reset();
		const fresh = a.init(ga4Only);
		await Promise.all([stale, fresh]);

		const verbs = (browser.window.dataLayer ?? []).map(
			(c) => Array.from(c as ArrayLike<unknown>)[0],
		);
		expect(verbs).toEqual(["consent", "js", "config"]);
		expect(browser.scripts).toHaveLength(1);
	});

	it("records an early decision and applies it at init", async () => {
		const browser = installBrowser();
		const a = new Analytics();

		await a.grantConsent();
		expect(trackerActivity(browser)).toEqual(NOTHING_LOADED);

		await a.init(CONFIG);
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
	});

	it("does not boot a disabled config even with consent", async () => {
		const browser = installBrowser("granted");
		const a = new Analytics();

		await a.init({ ...CONFIG, disabled: true });

		expect(trackerActivity(browser)).toEqual(NOTHING_LOADED);
	});

	it("notifies listeners of each decision until unsubscribed", () => {
		installBrowser();
		const a = new Analytics();
		const seen: ConsentState[] = [];
		const unsubscribe = a.onConsentChange((state) => seen.push(state));

		a.denyConsent();
		unsubscribe();
		void a.grantConsent();

		expect(seen).toEqual(["denied"]);
	});

	it("keeps the decision in memory when storage is blocked", async () => {
		const browser = installBrowser();
		Object.defineProperty(browser.window, "localStorage", {
			get() {
				throw new Error("SecurityError: site data blocked");
			},
		});
		const a = new Analytics();

		expect(localStorageConsentStore.read()).toBe("unset");
		await a.init(CONFIG);
		await a.grantConsent();

		expect(a.consent).toBe("granted");
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
	});

	it("accepts a custom consent store", async () => {
		const browser = installBrowser();
		const written: string[] = [];
		const a = new Analytics({
			consentStore: { read: () => "denied", write: (d) => written.push(d) },
		});

		await a.init(CONFIG);
		expect(trackerActivity(browser)).toEqual(NOTHING_LOADED);

		await a.grantConsent();
		expect(written).toEqual(["granted"]);
		expect(posthogModule.client.init).toHaveBeenCalledTimes(1);
	});
});

describe("analytics provider start-up window", () => {
	/** A fresh package whose posthog-js import stays open until `release()`. */
	const withHeldImport = async () => {
		let release: () => void = () => undefined;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { Analytics: Fresh } = await freshAnalytics({ gate });
		return { Fresh, release };
	};

	it("replays events tracked while posthog-js loads, in order, once it is ready", async () => {
		installBrowser("granted");
		const { Fresh, release } = await withHeldImport();
		const a = new Fresh();
		const booting = a.init({ posthog: { key: "phc_test" } });

		a.track("first");
		a.identify("user-1", { plan: "civilian" });
		a.track("second", { n: 2 });
		a.pageview("/x");
		expect(posthogModule.client.capture).not.toHaveBeenCalled();
		release();
		await booting;
		a.track("third");

		expect(posthogModule.client.capture.mock.calls).toEqual([
			["first", undefined],
			["second", { n: 2 }],
			["$pageview", { $current_url: "/x" }],
			["third", undefined],
		]);
		expect(posthogModule.client.identify).toHaveBeenCalledWith("user-1", { plan: "civilian" });
		expect(posthogModule.client.init.mock.invocationCallOrder[0]).toBeLessThan(
			posthogModule.client.capture.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("keeps only the newest MAX_BUFFERED_EVENTS while posthog-js loads", async () => {
		installBrowser("granted");
		const { Fresh, release } = await withHeldImport();
		const a = new Fresh();
		const booting = a.init({ posthog: { key: "phc_test" } });

		for (let i = 0; i < MAX_BUFFERED_EVENTS + 5; i++) a.track(`e${i}`);
		release();
		await booting;

		const names = posthogModule.client.capture.mock.calls.map(([name]) => name);
		expect(names).toHaveLength(MAX_BUFFERED_EVENTS);
		expect(names[0]).toBe("e5");
		expect(names.at(-1)).toBe(`e${MAX_BUFFERED_EVENTS + 4}`);
	});

	it("discards buffered events when reset() lands before PostHog is ready", async () => {
		installBrowser("granted");
		const { Fresh, release } = await withHeldImport();
		const a = new Fresh();
		const booting = a.init({ posthog: { key: "phc_test" } });
		a.track("buffered");

		a.reset();
		release();
		await booting;
		await a.init({ posthog: { key: "phc_test" } });

		expect(posthogModule.client.capture).not.toHaveBeenCalled();
	});

	it("discards buffered events when consent is withdrawn before PostHog is ready", async () => {
		installBrowser("granted");
		const { Fresh, release } = await withHeldImport();
		const a = new Fresh();
		const booting = a.init({ posthog: { key: "phc_test" } });
		a.track("buffered");

		a.denyConsent();
		release();
		await booting;

		expect(posthogModule.client.init).not.toHaveBeenCalled();
		expect(posthogModule.client.capture).not.toHaveBeenCalled();
	});

	it("never buffers when PostHog is not configured", async () => {
		installBrowser("granted");
		const a = new Analytics();
		await a.init({ ga4: { measurementId: GA4_ID } });

		a.track("e");

		expect(posthogModule.loads).toBe(0);
		expect(posthogModule.client.capture).not.toHaveBeenCalled();
	});

	it("does not replay buffered events when the posthog-js import fails", async () => {
		const browser = installBrowser("granted");
		const { Analytics: Fresh } = await freshAnalytics({ failure: new Error("chunk load failed") });
		const a = new Fresh();
		const booting = a.init(CONFIG);
		a.track("buffered");

		await expect(booting).rejects.toThrow();

		expect(posthogModule.client.capture).not.toHaveBeenCalled();
		expect(a.posthog).toBeNull();
		// GA4 still started, and the event queued for it follows js/config.
		const verbs = (browser.window.dataLayer ?? []).map(
			(c) => Array.from(c as ArrayLike<unknown>)[0],
		);
		expect(verbs).toEqual(["consent", "js", "config", "event"]);
	});

	it("queues GA4 js/config before any GA4 event, even while posthog-js loads", async () => {
		const browser = installBrowser("granted");
		const { Fresh, release } = await withHeldImport();
		const a = new Fresh();
		const booting = a.init(CONFIG);

		a.track("early");
		// GA4 starts without waiting for the PostHog import.
		await Promise.resolve();
		await Promise.resolve();
		const beforeRelease = (browser.window.dataLayer ?? []).map(
			(c) => Array.from(c as ArrayLike<unknown>)[0],
		);
		release();
		await booting;

		expect(beforeRelease).toEqual(["consent", "js", "config", "event"]);
		expect(browser.scripts).toHaveLength(1);
	});

	it("starts GA4 even though the posthog-js import fails", async () => {
		const browser = installBrowser("granted");
		const { Analytics: Fresh } = await freshAnalytics({ failure: new Error("chunk load failed") });
		const a = new Fresh();

		await expect(a.init(CONFIG)).rejects.toThrow();

		expect(browser.scripts).toHaveLength(1);
		const first = browser.window.dataLayer?.[0];
		expect(Array.from(first as ArrayLike<unknown>)[0]).toBe("consent");
	});
});
