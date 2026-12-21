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
 * @fileoverview Subscriber-error isolation shared by the socket and MQTT
 * transports.
 *
 * @module @resq-systems/telemetry/notify
 */

/** Receives an error thrown by a subscriber callback. */
export type SubscriberErrorHandler = (error: unknown) => void;

/**
 * Default reporter: `console.error`, as `TelemetrySocket` has always done.
 *
 * A throwing subscriber is a bug in that subscriber, so it must stay visible,
 * but it must never be fatal. Rethrowing (even from a microtask) would surface
 * as `uncaughtException` in Node and crash the process by default, letting one
 * broken consumer take down every other consumer and the host.
 */
function reportSubscriberError(error: unknown): void {
	console.error("[telemetry] subscriber callback threw; continuing delivery", error);
}

/**
 * Last-resort reporter for an `onError` handler that itself throws, kept
 * non-fatal for the same reason as {@link reportSubscriberError}.
 */
function reportHandlerError(error: unknown): void {
	console.error("[telemetry] onError handler threw while reporting a subscriber error", error);
}

/**
 * Build a function that invokes one subscriber callback in isolation.
 *
 * A consumer that throws must not affect any other consumer, nor the
 * transport's own state machine. The error is handed to `onError`, or reported
 * to `console.error` when no handler is given; if `onError` itself throws, that
 * error is reported to `console.error` too, so neither can break delivery or
 * crash the process.
 *
 * @param onError - Optional handler for errors thrown by subscribers.
 * @returns A function that runs `deliver(subscriber)` with that isolation.
 */
export function createNotifier(
	onError?: SubscriberErrorHandler,
): <T>(subscriber: T, deliver: (subscriber: T) => void) => void {
	return (subscriber, deliver) => {
		try {
			deliver(subscriber);
		} catch (error) {
			if (onError === undefined) {
				reportSubscriberError(error);
				return;
			}
			try {
				onError(error);
			} catch (handlerError) {
				reportHandlerError(handlerError);
			}
		}
	};
}
