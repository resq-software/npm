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
 * @fileoverview Framework-agnostic core of the unified PostHog + GA4 analytics
 * client: the typed event registry, the lazy-loading {@link Analytics}
 * singleton, and the standalone `track`/`identify`/`reset`/`pageview` helpers.
 *
 * Analytics is opt-in. No provider script, SDK import or tracker request
 * happens until the visitor accepts ({@link grantConsent}); a declined or
 * missing decision keeps every provider unloaded. See `./consent`.
 *
 * @module @resq-systems/analytics
 */

import type { LiteralUnion } from "@resq-systems/types";
import type { PostHog, PostHogConfig } from "posthog-js";
import {
	type ConsentDecision,
	type ConsentState,
	type ConsentStore,
	clearGa4Cookies,
	localStorageConsentStore,
} from "./consent";
import {
	type CookieDomain,
	type Ga4MeasurementId,
	type ResqSubdomain,
	toCookieDomain,
} from "./resq";

//#region Types

/**
 * Augmentable typed event registry. Consumers extend this via module
 * augmentation to get type-safe `track()` calls:
 *
 * ```ts
 * declare module "@resq-systems/analytics" {
 *   interface AnalyticsEvents {
 *     "briefing_requested": { tier: "civilian" | "defense" };
 *     "cta_clicked": { id: string; section: string };
 *   }
 * }
 * ```
 *
 * The base is intentionally empty (no string index signature): a signature
 * would collapse {@link EventName} to plain `string` and destroy autocomplete.
 * Keys only exist once a consumer augments this interface.
 */
// biome-ignore lint/suspicious/noEmptyInterface: augmentation-only registry — a body would add an index signature and collapse EventName to string
export interface AnalyticsEvents {}

/**
 * PostHog provider credentials and init overrides. The `key` is the only
 * required field; `host`/`uiHost` target non-default (EU or self-hosted)
 * regions and `options` is merged over the package defaults set in
 * {@link Analytics.init}.
 */
export interface PostHogProviderConfig {
	/** PostHog project API key (`phc_…`). The only required field. */
	key: string;
	/** Ingestion `api_host`; absence defaults to `https://us.i.posthog.com`. Set for EU or self-hosted regions. */
	host?: string;
	/** PostHog app host for toolbar/session links; absence leaves PostHog's own default. */
	uiHost?: string;
	/** Raw `posthog-js` init options merged *over* the package defaults, so a key set here wins. */
	options?: Partial<PostHogConfig>;
}

/**
 * GA4 provider config. `measurementId` is the branded {@link Ga4MeasurementId}
 * so only a sanitized ID reaches gtag; `domains` seeds the cross-subdomain
 * linker allow-list. Build one ergonomically with `ga4Stream` from
 * `@resq-systems/analytics/next`.
 */
export interface GA4ProviderConfig {
	/** Branded, sanitized GA4 Measurement ID; mint via {@link sanitizeGa4Id}. */
	measurementId: Ga4MeasurementId;
	/** Cross-subdomain linker allow-list for gtag's `linker.domains`; absence or `[]` skips linker setup entirely. */
	domains?: LiteralUnion<ResqSubdomain>[];
	/**
	 * Extra GA4 fields for the stream, sent on every `gtag("config", …)` command
	 * this package issues: at boot, and again with `user_id` from
	 * {@link Analytics.identify} / {@link Analytics.reset}. Merged over the
	 * `linker` built from `domains`, so a key set here wins. Absence sends only
	 * the package-built params.
	 *
	 * @example `{ allow_google_signals: false, allow_ad_personalization_signals: false }`
	 */
	configParams?: GtagConfigParams;
}

/**
 * Top-level analytics configuration passed to {@link Analytics.init}. Both
 * providers are optional so a consumer can run PostHog only, GA4 only, or
 * neither (e.g. `disabled` in preview environments).
 */
export interface AnalyticsConfig {
	/** PostHog provider; omit to run without PostHog. */
	posthog?: PostHogProviderConfig;
	/** GA4 provider; omit to run without GA4. Build one with `ga4Stream`. */
	ga4?: GA4ProviderConfig;
	/**
	 * Cross-subdomain cookie domain in normalized leading-dot form. Typed as the
	 * nominal {@link CookieDomain} so a bare host string is a compile error here:
	 * mint one with {@link toCookieDomain} / {@link inferCookieDomain} or take it
	 * from {@link resolveResqCookieDomain}.
	 */
	cookieDomain?: CookieDomain;
	/**
	 * Kill switch: when `true`, {@link Analytics.init} boots no providers and
	 * every dispatch method becomes a no-op (debug logging still fires). Use for
	 * preview/CI environments.
	 */
	disabled?: boolean;
	/** When `true`, `track`/`identify` log to `console.debug` before dispatch — even while `disabled`. */
	debug?: boolean;
}

/**
 * The set of trackable event names. Falls back to plain `string` until a
 * consumer augments {@link AnalyticsEvents}; once augmented, it becomes the
 * union of registered keys plus `(string & {})` so ad-hoc names still compile
 * while registered names autocomplete.
 */
export type EventName = keyof AnalyticsEvents extends never
	? string
	: keyof AnalyticsEvents | (string & {});

/**
 * Arguments accepted by {@link Analytics.track} after the event name, as a
 * rest tuple. For a registered event the payload arg is **required** exactly
 * when its type has at least one required key (`{}` is not assignable to it),
 * and optional otherwise. Unregistered names accept an optional free-form
 * property bag.
 */
export type TrackArgs<E extends EventName> = E extends keyof AnalyticsEvents
	? undefined extends AnalyticsEvents[E]
		? [properties?: AnalyticsEvents[E]]
		: // biome-ignore lint/complexity/noBannedTypes: `{} extends T` is the canonical "T has no required keys" probe
			{} extends AnalyticsEvents[E]
			? [properties?: AnalyticsEvents[E]]
			: [properties: AnalyticsEvents[E]]
	: [properties?: Record<string, unknown>];

/**
 * A single flat GA4 parameter value. GA4 rejects nested objects and arrays for
 * event params and user properties, so the leaf type is deliberately narrow.
 * `null` is included because clearing a value (e.g. `user_id: null` on reset) is
 * a first-class GA4 operation.
 */
type GtagParamValue = string | number | boolean | null | undefined;

/**
 * Flat parameter bag for `gtag("event", …)` and `gtag("set", …)`. Values are
 * primitives only — {@link primitivesOnly} enforces this at runtime; the type
 * enforces it at the call site.
 */
export type GtagEventParams = Readonly<Record<string, GtagParamValue>>;

/**
 * Parameters for `gtag("config", id, …)`. A superset of {@link GtagEventParams}
 * that also allows the two structured fields this package sets: the
 * cross-subdomain `linker` allow-list and the identity `user_id`. The tail is
 * widened to those value shapes (never `any`) so ad-hoc config keys still type.
 */
export interface GtagConfigParams {
	readonly linker?: { readonly domains?: readonly string[] };
	readonly user_id?: string | null;
	readonly [key: string]: GtagParamValue | { readonly domains?: readonly string[] };
}

/**
 * The discriminated union of gtag command tuples this package emits, keyed off
 * the first element (the command verb). Modeling the calls this way turns every
 * `gtag(...)` call site into a checked one: a wrong arity, a raw (unbranded)
 * measurement id, or a nested event param is a compile error rather than a
 * value silently dropped by GA4 at runtime.
 *
 * Covers the verbs actually used here (`js`, `config`, `event`, `set`) plus
 * `consent`, which is part of the gtag contract and cheap to model ahead of
 * need. Extend this union when a new verb is introduced.
 */
export type GtagCommand =
	| ["js", Date]
	| ["config", Ga4MeasurementId, GtagConfigParams?]
	| ["event", string, GtagEventParams?]
	| ["set", string, GtagEventParams]
	| ["consent", "default" | "update", Readonly<Record<string, "granted" | "denied">>];

interface GtagWindow {
	gtag?: (...args: GtagCommand) => void;
	/** gtag.js's command queue. It holds `arguments` objects, never plain arrays. */
	dataLayer?: unknown[];
	/** Google's documented per-stream opt-out flag, `ga-disable-<measurement id>`. */
	[optOutFlag: `ga-disable-${string}`]: boolean | undefined;
}

/** Options for constructing an {@link Analytics} instance. */
export interface AnalyticsOptions {
	/** Where the visitor's consent decision is kept. Defaults to `localStorage`. */
	consentStore?: ConsentStore;
}

/** Called with the new state whenever the visitor's consent decision changes. */
export type ConsentListener = (state: ConsentState) => void;

//#endregion

//#region Internal

/**
 * The most operations held per provider while that provider is still starting
 * (the `posthog-js` import in flight, or the gtag.js bootstrap not yet queued).
 * When the cap is reached the OLDEST operation is dropped to make room, so the
 * buffer can never grow without bound on a page whose provider never loads.
 */
export const MAX_BUFFERED_EVENTS = 100;

/** Push onto a bounded buffer, dropping the oldest entry when it is full. */
const pushBounded = <T>(buffer: T[], item: T): void => {
	// biome-ignore lint/plugin/no-queue-shifts: capped at MAX_BUFFERED_EVENTS (100) entries, so a shift moves at most 99 items.
	if (buffer.length >= MAX_BUFFERED_EVENTS) buffer.shift();
	buffer.push(item);
};

/**
 * How one provider's start-up for a boot ended: `"started"` (it ran, or was
 * cancelled by {@link Analytics.reset}) or `"stood-down"` (consent was withdrawn
 * before it acted, so a later grant must start it).
 */
type ProviderOutcome = "started" | "stood-down";

const isBrowser = (): boolean => typeof window !== "undefined";

/**
 * Google's documented gtag function, `function gtag(){dataLayer.push(arguments);}`.
 * gtag.js runs only commands queued as `arguments` objects and ignores a plain
 * array pushed onto `dataLayer`, so this must push `arguments` itself.
 */
function documentedGtag(..._command: GtagCommand): void {
	const w = window as unknown as GtagWindow;
	w.dataLayer = w.dataLayer ?? [];
	// biome-ignore lint/complexity/noArguments: gtag.js runs only commands queued as `arguments` objects
	w.dataLayer.push(arguments);
}

/**
 * Queue a gtag command. Uses the page's own `window.gtag` when it has one, and
 * otherwise defines it as {@link documentedGtag}, as Google's snippet does.
 */
const gtag = (...args: GtagCommand): void => {
	if (!isBrowser()) return;
	const w = window as unknown as GtagWindow;
	w.dataLayer = w.dataLayer ?? [];
	if (typeof w.gtag !== "function") w.gtag = documentedGtag;
	w.gtag(...args);
};

/**
 * Inject the gtag.js loader script once per measurement ID. Idempotent —
 * keyed off a `data-resq-ga4` attribute so repeat calls are no-ops.
 */
const loadGa4Script = (measurementId: string): void => {
	if (typeof document === "undefined") return;
	const selector = `script[data-resq-ga4="${measurementId}"]`;
	if (document.querySelector(selector)) return;
	const script = document.createElement("script");
	script.async = true;
	script.src = `https://www.googletagmanager.com/gtag/js?id=${encodeURIComponent(measurementId)}`;
	script.dataset.resqGa4 = measurementId;
	document.head.appendChild(script);
};

/**
 * The params every `gtag("config", …)` command for the stream carries: the
 * linker built from `domains`, with the consumer's `configParams` merged over it.
 */
const ga4ConfigParams = (provider: GA4ProviderConfig): GtagConfigParams => ({
	...(provider.domains?.length ? { linker: { domains: provider.domains } } : {}),
	...provider.configParams,
});

/** Set or clear Google's per-stream opt-out flag, which stops gtag.js sending for that stream. */
const setGa4OptOut = (measurementId: string, optedOut: boolean): void => {
	if (!isBrowser()) return;
	(window as unknown as GtagWindow)[`ga-disable-${measurementId}`] = optedOut;
};

/**
 * GA4 only accepts flat objects with primitive values for event params and
 * user properties. Filter out anything else so a stray nested object can't
 * silently drop the whole event server-side.
 */
const primitivesOnly = (
	props?: Record<string, unknown>,
): Record<string, string | number | boolean> => {
	if (!props) return {};
	const out: Record<string, string | number | boolean> = {};
	for (const [k, v] of Object.entries(props)) {
		if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
			// defineProperty, not `out[k] = v`: assigning `__proto__` hits the
			// inherited setter and silently drops the param.
			Object.defineProperty(out, k, {
				value: v,
				enumerable: true,
				writable: true,
				configurable: true,
			});
		}
	}
	return out;
};

//#endregion

//#region Public API

/**
 * Unified analytics facade over PostHog and GA4. A single shared instance
 * ({@link analytics}) is initialised once via {@link Analytics.init}; every
 * method is a no-op until then, while `disabled`, and until the visitor has
 * accepted analytics, so call sites never need their own guards.
 *
 * Consent comes first. `init` only records the configuration; the providers
 * boot when the visitor accepts ({@link Analytics.grantConsent}) or when an
 * earlier acceptance is already stored. Before that no script is injected,
 * `posthog-js` is not imported and nothing is sent.
 *
 * PostHog is imported lazily on boot so non-analytics page loads pay nothing,
 * and every event fans out to whichever providers are configured.
 *
 * @example
 * ```ts
 * const a = new Analytics();
 * await a.init({ posthog: { key: "phc_…" } }); // loads nothing yet
 * await a.grantConsent(); // the visitor clicked "Accept"
 * a.track("cta_clicked", { id: "hero" });
 * ```
 */
export class Analytics {
	#config: AnalyticsConfig | null = null;
	#posthog: PostHog | null = null;
	#initPromise: Promise<void> | null = null;
	#bootPromise: Promise<void> | null = null;
	#ga4Started = false;
	/** True while the `posthog-js` import / `posthog.init` of the live boot is in flight. */
	#phPending = false;
	/** The current PostHog start-up cycle of the running boot. */
	#phTask: Promise<ProviderOutcome> | null = null;
	/** The current GA4 start-up cycle of the running boot. */
	#gaTask: Promise<ProviderOutcome> | null = null;
	/** PostHog stood down while consent was withdrawn: a grant must restart it. */
	#phParked = false;
	/** GA4 stood down while consent was withdrawn: a grant must restart it. */
	#gaParked = false;
	/** True from boot until the live boot has queued GA4's consent/js/config commands. */
	#gaPending = false;
	/** PostHog operations received while PostHog was still loading, oldest first. */
	readonly #phBuffer: ((client: PostHog) => void)[] = [];
	/** GA4 operations received before GA4's js/config were queued, oldest first. */
	readonly #gaBuffer: (() => void)[] = [];
	/** Bumped by {@link reset}; a boot that sees it change was cancelled and must stop. */
	#epoch = 0;
	#consent: ConsentState | null = null;
	readonly #store: ConsentStore;
	readonly #listeners = new Set<ConsentListener>();

	/** @param options - Where to keep the consent decision; defaults to `localStorage`. */
	constructor(options: AnalyticsOptions = {}) {
		this.#store = options.consentStore ?? localStorageConsentStore;
	}

	/** The active configuration, or `null` before init / after {@link reset}. */
	get config(): Readonly<AnalyticsConfig> | null {
		return this.#config;
	}

	/**
	 * The lazily-loaded PostHog client, or `null` until PostHog init resolves.
	 * Exposed for advanced features (feature flags, group identify) not on this
	 * facade.
	 */
	get posthog(): PostHog | null {
		return this.#posthog;
	}

	/**
	 * The visitor's consent state: `"granted"`, `"denied"`, or `"unset"` when
	 * they have not chosen yet. Read from the consent store on first access.
	 */
	get consent(): ConsentState {
		this.#consent ??= this.#store.read();
		return this.#consent;
	}

	/**
	 * Record the configuration and, if the visitor has already accepted
	 * analytics, boot the configured providers.
	 *
	 * Idempotent and not cancellable by the caller: the first call wins and every later call
	 * returns the *same* cached promise — the second call's `config` is ignored,
	 * so a double-mount never re-inits PostHog / GA4. Concurrent calls are safe
	 * for this reason; there is no `AbortSignal`.
	 *
	 * Without stored consent it only records the config and resolves with no
	 * effects: no script, no SDK import, no request. {@link grantConsent} boots
	 * the providers later.
	 *
	 * Boot effects (browser only, when not `disabled`, after consent):
	 * dynamically imports `posthog-js`, calls `posthog.init`, injects the gtag.js
	 * `<script>` into `document.head`, defines `window.gtag` as Google's snippet
	 * does (unless the page already has one) and queues commands through it onto
	 * `window.dataLayer`, and stores the PostHog client on this instance. PostHog
	 * and GA4 start independently: GA4 does not wait for the `posthog-js` import,
	 * and a failed import does not stop GA4. On the
	 * server or when `config.disabled` is set it resolves immediately with no
	 * effects.
	 *
	 * @param config - PostHog/GA4 credentials plus cross-subdomain and debug flags.
	 * @returns A promise that resolves once provider bootstrapping (if any) has
	 *   settled. It **rejects** if the `posthog-js` dynamic import fails (e.g. a
	 *   chunk load error), `posthog.init` throws, or GA4 start-up throws (e.g. a
	 *   page-defined `window.gtag` that throws); the providers start independently,
	 *   so one failing never stops the other. Because the promise is cached, a
	 *   failed init is never retried — every later call re-returns the rejection.
	 */
	init(config: AnalyticsConfig): Promise<void> {
		if (this.#initPromise) return this.#initPromise;
		this.#config = config;
		this.#initPromise = this.consent === "granted" ? this.#boot() : Promise.resolve();
		return this.#initPromise;
	}

	/**
	 * The visitor accepted analytics: store the decision and boot the configured
	 * providers (or re-enable them after an earlier withdrawal on this page).
	 * Before {@link init} it only stores the decision; `init` then boots.
	 *
	 * @returns The boot promise, with the same rejection conditions as {@link init}.
	 */
	grantConsent(): Promise<void> {
		this.#setConsent("granted");
		if (!this.#config) return Promise.resolve();
		if (this.#bootPromise) {
			this.#resume();
			this.#restartParked(this.#config, this.#epoch);
			return this.#bootPromise;
		}
		return this.#boot();
	}

	/**
	 * The visitor declined or withdrew consent: store the decision and stop
	 * collection. Providers that never loaded stay unloaded. Providers that did
	 * load are switched off for the rest of the page — PostHog is opted out
	 * (which also clears its stored identifiers) and GA4 is disabled with its
	 * `_ga` cookies deleted.
	 */
	denyConsent(): void {
		this.#setConsent("denied");
		this.#discardBuffered();
		this.#posthog?.opt_out_capturing();
		const ga4 = this.#config?.ga4;
		if (ga4 && this.#ga4Started) {
			gtag("consent", "update", { analytics_storage: "denied" });
			setGa4OptOut(ga4.measurementId, true);
			clearGa4Cookies(this.#config?.cookieDomain);
		}
	}

	/**
	 * Subscribe to consent changes (e.g. to hide a banner once the visitor has
	 * chosen).
	 *
	 * @param listener - Called with the new state after every decision.
	 * @returns A function that removes the listener.
	 */
	onConsentChange(listener: ConsentListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}

	#setConsent(decision: ConsentDecision): void {
		this.#consent = decision;
		this.#store.write(decision);
		for (const listener of this.#listeners) listener(decision);
	}

	#boot(): Promise<void> {
		const config = this.#config;
		if (!config) return Promise.resolve();
		this.#bootPromise ??= this.#bootstrap(config, this.#epoch);
		return this.#bootPromise;
	}

	/** Re-enable providers that were loaded, then switched off by {@link denyConsent}. */
	#resume(): void {
		this.#posthog?.opt_in_capturing();
		const ga4 = this.#config?.ga4;
		if (ga4 && this.#ga4Started) {
			setGa4OptOut(ga4.measurementId, false);
			gtag("consent", "update", { analytics_storage: "granted" });
		}
	}

	/** Whether events may be dispatched: initialised, enabled, and consented. */
	#canSend(): boolean {
		return Boolean(this.#config && !this.#config.disabled && this.consent === "granted");
	}

	/** Drop everything buffered for a provider that has not started: it must never be sent. */
	#discardBuffered(): void {
		this.#phBuffer.length = 0;
		this.#gaBuffer.length = 0;
	}

	/**
	 * Route a PostHog operation: run it now when the client is ready, buffer it
	 * while the client is still loading, and drop it otherwise (PostHog not
	 * configured, or its load failed).
	 */
	#toPostHog(op: (client: PostHog) => void): void {
		if (this.#posthog) op(this.#posthog);
		else if (this.#phPending) pushBounded(this.#phBuffer, op);
	}

	/**
	 * Route a GA4 operation: run it now once GA4's `js`/`config` commands are
	 * queued, and buffer it until then so no event precedes them in `dataLayer`.
	 */
	#toGa4(op: () => void): void {
		if (this.#gaPending && !this.#ga4Started) pushBounded(this.#gaBuffer, op);
		else op();
	}

	/**
	 * Start every configured provider for this boot.
	 *
	 * State model: each provider start-up settles as `"started"`/`"failed"` (final
	 * for this boot, its pending flag clears and its buffer drains or is dropped)
	 * or `"stood-down"` (consent was withdrawn before it could act, so it did
	 * nothing and stays pending). Each provider runs its own cycle
	 * ({@link #driveProvider}): a stand-down while consent is granted again
	 * restarts at once, and a stand-down while consent is still withdrawn parks
	 * the provider until {@link grantConsent} restarts it ({@link #restartParked}),
	 * without waiting for the other provider to settle. After any deny / re-grant
	 * interleaving every configured provider is therefore started exactly once.
	 * A provider that failed is never retried by this boot.
	 */
	async #bootstrap(config: AnalyticsConfig, epoch: number): Promise<void> {
		if (config.disabled || !isBrowser()) return;
		this.#phPending = Boolean(config.posthog);
		this.#gaPending = Boolean(config.ga4);
		this.#phParked = false;
		this.#gaParked = false;
		// The providers start independently: a slow or failing `posthog-js` import
		// must neither delay GA4 nor leave it receiving events without js/config.
		// Each one runs its own start / stand-down / restart cycle, so a provider
		// that stood down is restarted by the next grant without waiting for the
		// other provider's start-up to settle.
		const initialPh: Promise<ProviderOutcome> = this.#driveProvider("posthog", config, epoch);
		const initialGa: Promise<ProviderOutcome> = this.#driveProvider("ga4", config, epoch);
		this.#phTask = initialPh;
		this.#gaTask = initialGa;
		this.#observe(initialPh);
		this.#observe(initialGa);
		let posthogResult: PromiseSettledResult<ProviderOutcome>;
		let ga4Result: PromiseSettledResult<ProviderOutcome>;
		for (;;) {
			const phTask: Promise<ProviderOutcome> = this.#phTask ?? initialPh;
			const gaTask: Promise<ProviderOutcome> = this.#gaTask ?? initialGa;
			[posthogResult, ga4Result] = await Promise.allSettled([phTask, gaTask]);
			// {@link reset} ran while a provider was loading: this boot belongs to a
			// discarded configuration, so it must not touch the (now reset) instance.
			if (epoch !== this.#epoch) return;
			// A re-grant restarted a stood-down provider while the other was still
			// settling: wait for the replacement too.
			if (phTask !== this.#phTask || gaTask !== this.#gaTask) continue;
			if (this.consent === "granted" && this.#restartParked(config, epoch)) continue;
			break;
		}
		if (this.consent !== "granted") {
			// Declined and not re-granted: forget this boot and let a later
			// acceptance run a fresh one (a provider that already started is resumed
			// rather than started twice).
			this.#bootPromise = null;
			this.#phPending = false;
			this.#gaPending = false;
			this.#discardBuffered();
		}
		if (posthogResult.status === "rejected") throw posthogResult.reason;
		if (ga4Result.status === "rejected") throw ga4Result.reason;
	}

	/**
	 * Run one provider's start-up for a boot until it started, failed, or stood
	 * down with consent still withdrawn. A stand-down while consent is granted
	 * again is restarted at once; a stand-down while consent is withdrawn parks
	 * the provider until {@link grantConsent} restarts it.
	 */
	async #driveProvider(
		name: "posthog" | "ga4",
		config: AnalyticsConfig,
		epoch: number,
	): Promise<ProviderOutcome> {
		for (;;) {
			const outcome =
				name === "posthog"
					? await this.#initPostHog(config, epoch)
					: await this.#startGa4(config, epoch);
			if (outcome !== "stood-down" || epoch !== this.#epoch) return outcome;
			if (this.consent !== "granted") {
				if (name === "posthog") this.#phParked = true;
				else this.#gaParked = true;
				return outcome;
			}
		}
	}

	/**
	 * Start again every provider parked by a withdrawal, now that consent is
	 * granted. Each restarts on its own: neither waits for the other's start-up.
	 *
	 * @returns Whether any provider was restarted.
	 */
	#restartParked(config: AnalyticsConfig, epoch: number): boolean {
		let restarted = false;
		if (this.#phParked) {
			this.#phParked = false;
			this.#phTask = this.#driveProvider("posthog", config, epoch);
			this.#observe(this.#phTask);
			restarted = true;
		}
		if (this.#gaParked) {
			this.#gaParked = false;
			this.#gaTask = this.#driveProvider("ga4", config, epoch);
			this.#observe(this.#gaTask);
			restarted = true;
		}
		return restarted;
	}

	/**
	 * Mark a provider task as observed so a rejection that settles before
	 * {@link #bootstrap} next awaits it is not reported as unhandled. The outcome
	 * is still read, and rethrown, from the task itself.
	 */
	#observe(task: Promise<ProviderOutcome>): void {
		task.catch(() => undefined);
	}

	/** Start GA4 for a boot, independently of PostHog. */
	async #startGa4(config: AnalyticsConfig, epoch: number): Promise<ProviderOutcome> {
		const provider = config.ga4;
		if (!provider) return "started";
		let outcome: ProviderOutcome = "started";
		try {
			// Yield once so a decision made in the same tick as the boot (accept
			// followed straight by decline) is honoured before anything is injected.
			await Promise.resolve();
			if (epoch !== this.#epoch) return "started";
			if (this.consent !== "granted") {
				outcome = "stood-down";
				return outcome;
			}
			if (this.#ga4Started) {
				// A boot cancelled by a decline had already started GA4: resume it.
				setGa4OptOut(provider.measurementId, false);
				gtag("consent", "update", { analytics_storage: "granted" });
			} else {
				this.#initGa4(provider);
			}
			return outcome;
		} finally {
			// A stood-down start stays pending so events tracked after a re-grant
			// keep queueing behind the js/config commands that are still to come.
			if (epoch === this.#epoch && outcome !== "stood-down") {
				this.#gaPending = false;
				this.#flushGa4(config, epoch);
			}
		}
	}

	/**
	 * Replay what was buffered while GA4 started. Each operation is isolated (one
	 * failing call does not drop the rest) and the replay stops as soon as the
	 * instance is reset or consent is withdrawn, so a stale `identify` can never
	 * leave after the reset that cleared it.
	 */
	#flushGa4(config: AnalyticsConfig, epoch: number): void {
		const ops = this.#gaBuffer.splice(0);
		if (!this.#ga4Started) return;
		for (const op of ops) {
			if (epoch !== this.#epoch || this.consent !== "granted") return;
			try {
				op();
			} catch (error) {
				if (config.debug) console.debug("[analytics] buffered GA4 call failed", error);
			}
		}
	}

	async #initPostHog(config: AnalyticsConfig, epoch: number): Promise<ProviderOutcome> {
		const provider = config.posthog;
		if (!provider) return "started";
		let outcome: ProviderOutcome = "started";
		try {
			outcome = await this.#loadPostHog(config, provider, epoch);
			return outcome;
		} finally {
			if (epoch === this.#epoch && outcome !== "stood-down") {
				this.#phPending = false;
				// Anything still buffered means PostHog never became ready.
				this.#phBuffer.length = 0;
			}
		}
	}

	async #loadPostHog(
		config: AnalyticsConfig,
		provider: NonNullable<AnalyticsConfig["posthog"]>,
		epoch: number,
	): Promise<ProviderOutcome> {
		const existing = this.#posthog;
		if (existing) {
			// Already initialised by an earlier boot that a decline cut short: opt it
			// back in rather than calling `posthog.init` a second time.
			if (this.consent !== "granted") return "stood-down";
			existing.opt_in_capturing();
			this.#replayPostHog(config, existing, epoch);
			return "started";
		}
		const mod = await import("posthog-js");
		// Reset during the import: never initialise a client for a discarded boot.
		if (epoch !== this.#epoch) return "started";
		// Declined during the import: never initialise, so nothing is captured.
		if (this.consent !== "granted") return "stood-down";
		const posthog = (mod as { default?: PostHog }).default ?? (mod as unknown as PostHog);
		const baseOptions: Partial<PostHogConfig> = {
			api_host: provider.host ?? "https://us.i.posthog.com",
			ui_host: provider.uiHost,
			capture_pageview: "history_change",
			person_profiles: "identified_only",
			cross_subdomain_cookie: true,
		};
		if (config.cookieDomain) {
			(baseOptions as Record<string, unknown>).cookie_domain = config.cookieDomain;
		}
		posthog.init(provider.key, { ...baseOptions, ...provider.options });
		this.#posthog = posthog;
		this.#replayPostHog(config, posthog, epoch);
		return "started";
	}

	/**
	 * Replay what arrived while PostHog was loading, in order, before any later
	 * call. Each operation is isolated; the replay stops when the instance is
	 * reset or consent is withdrawn.
	 */
	#replayPostHog(config: AnalyticsConfig, posthog: PostHog, epoch: number): void {
		for (const op of this.#phBuffer.splice(0)) {
			if (epoch !== this.#epoch || this.consent !== "granted") return;
			try {
				op(posthog);
			} catch (error) {
				// One failing replayed call must not drop the rest or fail the boot.
				if (config.debug) console.debug("[analytics] buffered call failed", error);
			}
		}
	}

	#initGa4(provider: GA4ProviderConfig): void {
		// Runs only after the visitor accepted analytics. That consent covers
		// measurement, not advertising, so Consent Mode keeps the ad signals off.
		gtag("consent", "default", {
			ad_storage: "denied",
			ad_user_data: "denied",
			ad_personalization: "denied",
			analytics_storage: "granted",
		});
		setGa4OptOut(provider.measurementId, false);
		this.#ga4Started = true;
		loadGa4Script(provider.measurementId);
		gtag("js", new Date());
		gtag("config", provider.measurementId, ga4ConfigParams(provider));
	}

	/**
	 * Emit an event to every configured provider. Registered events (via
	 * {@link AnalyticsEvents} augmentation) get a typed, sometimes-required
	 * payload; ad-hoc names accept an optional free-form bag. GA4 params are
	 * flattened to primitives by {@link primitivesOnly} before dispatch.
	 *
	 * Effectful, never throws: a no-op before {@link init}, while `disabled` and
	 * without the visitor's consent (a `debug` log still fires first). Otherwise
	 * forwards to `posthog.capture` and pushes a gtag `event` command onto
	 * `window.dataLayer`. While a provider is still starting (the `posthog-js`
	 * import in flight, or GA4's `js`/`config` not yet queued) the call is
	 * buffered for that provider — at most {@link MAX_BUFFERED_EVENTS}, oldest
	 * dropped first — and replayed in order once it is ready; {@link reset},
	 * {@link denyConsent} and a failed PostHog import discard it.
	 *
	 * @template E - The event name, narrowed to a registered key when one exists.
	 * @param event - The event name.
	 * @param args - The event payload, shaped by {@link TrackArgs}.
	 * @example
	 * ```ts
	 * analytics.track("cta_clicked", { id: "hero" });
	 * ```
	 */
	track<E extends EventName>(event: E, ...args: TrackArgs<E>): void {
		if (!this.#config) return;
		const [properties] = args as [Record<string, unknown> | undefined];
		if (this.#config.debug) {
			console.debug("[analytics] track", event, properties);
		}
		if (!this.#canSend()) return;
		this.#toPostHog((ph) => ph.capture(event, properties));
		if (this.#config.ga4) {
			const params = primitivesOnly(properties);
			this.#toGa4(() => gtag("event", event, params));
		}
	}

	/**
	 * Bind a stable identity to the current session across both providers. Call
	 * on sign-in; GA4 traits are flattened to primitives and the `user_id` is set
	 * on the measurement config.
	 *
	 * Effectful, never throws: a no-op before {@link init}, while `disabled` and
	 * without the visitor's consent (a `debug` log still fires first). Otherwise
	 * calls `posthog.identify` and emits gtag `set`/`config` commands on
	 * `window.dataLayer`. Buffered while a provider is still starting, exactly as
	 * {@link track} describes.
	 *
	 * @param userId - The stable user identifier.
	 * @param traits - Optional user properties / person profile fields.
	 */
	identify(userId: string, traits?: Record<string, unknown>): void {
		if (!this.#config) return;
		if (this.#config.debug) {
			console.debug("[analytics] identify", userId, traits);
		}
		if (!this.#canSend()) return;
		this.#toPostHog((ph) => ph.identify(userId, traits));
		const ga4 = this.#config.ga4;
		if (ga4) {
			const userProperties = primitivesOnly(traits);
			this.#toGa4(() => {
				gtag("set", "user_properties", userProperties);
				gtag("config", ga4.measurementId, { ...ga4ConfigParams(ga4), user_id: userId });
			});
		}
	}

	/**
	 * Clear the bound identity and tear down local state. Call on sign-out: it
	 * clears GA4's `user_id`, resets PostHog, and drops the cached config so a
	 * later {@link init} can boot cleanly.
	 *
	 * Effectful, never throws, and idempotent: it runs regardless of the
	 * `disabled` flag, and mutates instance state (`config`, `posthog`, and the
	 * cached init and boot promises all reset to `null`). Calling it on an
	 * uninitialised instance is a harmless no-op. The visitor's consent decision
	 * is kept: signing out is not a privacy choice.
	 *
	 * A boot still in flight (awaiting the `posthog-js` import) is cancelled: when
	 * it resumes it sees that the instance was reset and returns without calling
	 * `posthog.init`, storing a client, or starting GA4. The promise it returned
	 * to its caller still resolves normally. Calls buffered for a provider that was
	 * still starting are discarded, never replayed.
	 */
	reset(): void {
		const ga4 = this.#config?.ga4;
		if (ga4 && this.#ga4Started) {
			gtag("config", ga4.measurementId, { ...ga4ConfigParams(ga4), user_id: null });
		}
		this.#posthog?.reset();
		// Cancel any boot still awaiting `posthog-js`: it checks this epoch.
		this.#epoch += 1;
		this.#config = null;
		this.#posthog = null;
		this.#initPromise = null;
		this.#bootPromise = null;
		this.#phTask = null;
		this.#gaTask = null;
		this.#phParked = false;
		this.#gaParked = false;
		this.#ga4Started = false;
		this.#phPending = false;
		this.#gaPending = false;
		this.#discardBuffered();
	}

	/**
	 * Manually emit a pageview. Most consumers do **not** need to call this:
	 * PostHog's `capture_pageview: "history_change"` (set in init) auto-captures
	 * SPA navigation, and GA4's Enhanced Measurement (UI default) does the same
	 * for gtag.js. Only call manually if you've disabled both auto-captures, or
	 * for first-paint pageviews before init has resolved.
	 *
	 * Effectful, never throws: a no-op before {@link init}, while `disabled` and
	 * without the visitor's consent (no `debug` log here, unlike
	 * `track`/`identify`). Otherwise emits a PostHog `$pageview` and a gtag
	 * `page_view` event. Buffered while a provider is still starting, exactly as
	 * {@link track} describes.
	 *
	 * @param url - Explicit page URL; defaults to the current location.
	 */
	pageview(url?: string): void {
		if (!this.#canSend()) return;
		this.#toPostHog((ph) => ph.capture("$pageview", url ? { $current_url: url } : undefined));
		if (this.#config?.ga4) {
			this.#toGa4(() => gtag("event", "page_view", url ? { page_location: url } : {}));
		}
	}
}

/** The process-wide analytics singleton bound by the standalone helpers below. */
export const analytics = new Analytics();

/**
 * Initialise the shared {@link analytics} singleton. Convenience wrapper over
 * {@link Analytics.init}.
 *
 * @param config - PostHog/GA4 credentials plus cross-subdomain and debug flags.
 * @returns A promise that resolves once provider bootstrapping has settled, and
 *   rejects on the same conditions as {@link Analytics.init} (failed `posthog-js`
 *   import, `posthog.init` throw, or a GA4 start-up throw).
 */
export const initAnalytics = (config: AnalyticsConfig): Promise<void> => analytics.init(config);

/**
 * Emit an event through the shared {@link analytics} singleton. Convenience
 * wrapper over {@link Analytics.track}.
 *
 * @template E - The event name, narrowed to a registered key when one exists.
 * @param event - The event name.
 * @param args - The event payload, shaped by {@link TrackArgs}.
 */
export function track<E extends EventName>(event: E, ...args: TrackArgs<E>): void {
	analytics.track(event, ...args);
}

/**
 * Bind an identity on the shared {@link analytics} singleton. Convenience
 * wrapper over {@link Analytics.identify}.
 *
 * @param userId - The stable user identifier.
 * @param traits - Optional user properties / person profile fields.
 */
export const identify = (userId: string, traits?: Record<string, unknown>): void =>
	analytics.identify(userId, traits);

/**
 * Clear identity and state on the shared {@link analytics} singleton.
 * Convenience wrapper over {@link Analytics.reset}.
 */
export const reset = (): void => analytics.reset();

/**
 * Emit a manual pageview through the shared {@link analytics} singleton.
 * Convenience wrapper over {@link Analytics.pageview}.
 *
 * @param url - Explicit page URL; defaults to the current location.
 */
export const pageview = (url?: string): void => analytics.pageview(url);

/**
 * The visitor accepted analytics. Convenience wrapper over
 * {@link Analytics.grantConsent} on the shared {@link analytics} singleton.
 *
 * @returns The provider boot promise.
 */
export const grantConsent = (): Promise<void> => analytics.grantConsent();

/**
 * The visitor declined or withdrew analytics. Convenience wrapper over
 * {@link Analytics.denyConsent} on the shared {@link analytics} singleton.
 */
export const denyConsent = (): void => analytics.denyConsent();

/**
 * The visitor's current consent state on the shared {@link analytics} singleton.
 *
 * @returns `"granted"`, `"denied"`, or `"unset"` before the visitor has chosen.
 */
export const getConsent = (): ConsentState => analytics.consent;

/**
 * Subscribe to consent changes on the shared {@link analytics} singleton.
 *
 * @param listener - Called with the new state after every decision.
 * @returns A function that removes the listener.
 */
export const onConsentChange = (listener: ConsentListener): (() => void) =>
	analytics.onConsentChange(listener);

export {
	CONSENT_STORAGE_KEY,
	type ConsentDecision,
	type ConsentState,
	type ConsentStore,
	localStorageConsentStore,
} from "./consent";

// ResQ-specific helpers are re-exported here so consumers get one import
// surface: adding a fourth subdomain or tightening the GA4-ID regex is one
// version bump instead of three coordinated edits across the consumer repos.
export {
	GA4_ID_PATTERN,
	isCookieDomain,
	RESQ_SUBDOMAIN_ALLOWLIST,
	resolveResqCookieDomain,
	sanitizeGa4Id,
	toCookieDomain,
} from "./resq";
export type { CookieDomain, Ga4MeasurementId, ResqSubdomain } from "./resq";

/**
 * Derive the shared registrable-root cookie domain from a set of hosts. Returns
 * the longest common dot-suffix in normalized leading-dot {@link CookieDomain}
 * form (e.g. `["research.resq.software", "viz.resq.software"]` →
 * `".resq.software"`), or `undefined` when the hosts share no multi-label root.
 *
 * Pure and total: never throws. An empty input list, or hosts whose only common
 * suffix is a single label, yields the `undefined` sentinel.
 *
 * @param domains - The hosts to reduce to their shared registrable root.
 * @returns The branded shared {@link CookieDomain}, or the `undefined` sentinel
 *   when there is no shared multi-label root.
 * @example
 * ```ts
 * inferCookieDomain(["research.resq.software", "viz.resq.software"]);
 * // → branded ".resq.software"
 * inferCookieDomain(["a.example.com", "b.other.org"]); // → undefined
 * ```
 */
export const inferCookieDomain = (domains: string[]): CookieDomain | undefined => {
	if (domains.length === 0) return undefined;
	const parts = domains.map((d) => d.replace(/^\./, "").split("."));
	const minLen = Math.min(...parts.map((p) => p.length));
	let shared: string | undefined;
	for (let i = 1; i <= minLen; i++) {
		const slice = parts.map((p) => p.slice(-i).join("."));
		if (slice.every((s) => s === slice[0])) {
			shared = slice[0];
		} else {
			break;
		}
	}
	if (!shared?.includes(".")) return undefined;
	return toCookieDomain(shared) ?? undefined;
};

//#endregion
