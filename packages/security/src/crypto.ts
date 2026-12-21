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
 * @fileoverview Server-side cryptographic utilities — AES-256-GCM authenticated
 * encryption, SHA-256 hashing, secure token generation, and PII masking — guarded
 * by nominal branded types for keys, ciphertext, and masked output. Supports SOC 2,
 * ISO 27001, and NIST 800-53 SC-28 (data at rest) / SC-13 (cryptographic protection)
 * controls.
 *
 * @module @resq-systems/security/crypto
 */

import {
	type Brand,
	brandRefiner,
	type PositiveInt,
	toPositiveInt,
	unsafeBrand,
} from "@resq-systems/types";
import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt } from "node:crypto";
import { promisify } from "node:util";

//#region Constants
const scryptAsync = promisify(scrypt);

/** AES-256-GCM encryption algorithm. */
const ALGORITHM = "aes-256-gcm";
/** Initialization vector length in bytes. */
const IV_LENGTH = 16;
/** Authentication tag length in bytes. */
const AUTH_TAG_LENGTH = 16;
/** Salt length for key derivation, in bytes. */
const SALT_LENGTH = 32;
/** Derived key length in bytes (256 bits for AES-256). */
const KEY_LENGTH = 32;
//#endregion

//#region Branded Types

/**
 * Base64 AES-256-GCM payload produced by {@link encryptData} — the
 * `salt | iv | authTag | ciphertext` envelope. Only {@link decryptData}
 * should consume a value of this type; read one back from storage through
 * {@link toCiphertext}.
 */
export type Ciphertext = Brand<string, "Ciphertext">;

/**
 * A secret accepted by {@link encryptData}/{@link decryptData} as the
 * scrypt password. Mint one at the boundary where the secret enters the
 * process (typically from `process.env`) via {@link toEncryptionKey}.
 */
export type EncryptionKey = Brand<string, "EncryptionKey">;

/** Cryptographically random hex token minted by {@link generateSecureToken}. */
export type SecureToken = Brand<string, "SecureToken">;

/** Lowercase 64-char SHA-256 hex digest produced by {@link hashData}. */
export type Sha256Hex = Brand<string, "Sha256Hex">;

/** A PII string masked for safe logging by {@link maskPII}/{@link maskEmail}. */
export type Masked = Brand<string, "Masked">;

/** Minimum decoded byte length of a well-formed {@link Ciphertext} envelope. */
const CIPHERTEXT_MIN_BYTES = SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH;

/**
 * Smart constructors for {@link EncryptionKey}. The runtime check is a
 * non-empty string — scrypt stretches any non-empty secret into a 256-bit
 * key, so entropy is the caller's responsibility, but an empty key is
 * always a bug.
 */
const EncryptionKeyBrand = brandRefiner<string, "EncryptionKey">(
	(value) => value.length > 0,
	"encryption key",
);

/** Type guard: `true` when `value` is a usable {@link EncryptionKey}. */
export const isEncryptionKey = EncryptionKeyBrand.is;
/** Assert `value` is a non-empty secret and brand it, throwing otherwise. */
export const toEncryptionKey = EncryptionKeyBrand.from;
/** Return `value` branded as an {@link EncryptionKey}, or `null` when empty. */
export const coerceEncryptionKey = EncryptionKeyBrand.coerce;
/** Brand `value` as an {@link EncryptionKey} without checking. */
export const unsafeEncryptionKey = EncryptionKeyBrand.unsafe;

/**
 * Smart constructors for {@link Ciphertext}. The runtime check verifies the
 * value base64-decodes to at least the fixed envelope header size — enough
 * to reject truncated or non-base64 input before it reaches
 * {@link decryptData}.
 */
const CiphertextBrand = brandRefiner<string, "Ciphertext">(
	(value) => value.length > 0 && Buffer.from(value, "base64").length >= CIPHERTEXT_MIN_BYTES,
	"ciphertext",
);

/** Type guard: `true` when `value` is a well-formed {@link Ciphertext} envelope. */
export const isCiphertext = CiphertextBrand.is;
/** Assert `value` is a well-formed envelope and brand it, throwing otherwise. */
export const toCiphertext = CiphertextBrand.from;
/** Return `value` branded as a {@link Ciphertext}, or `null` when malformed. */
export const coerceCiphertext = CiphertextBrand.coerce;
/** Brand `value` as a {@link Ciphertext} without checking. */
export const unsafeCiphertext = CiphertextBrand.unsafe;
//#endregion

//#region Internal

/**
 * Derive a 32-byte (AES-256) key from a password and per-record salt
 * using scrypt with Node's default cost parameters.
 *
 * Internal helper — used inside the encrypt/decrypt round-trip because
 * the salt must travel alongside the ciphertext for decryption to
 * succeed.
 *
 * @internal
 */
async function deriveKey(password: string, salt: Buffer): Promise<Buffer> {
	return (await scryptAsync(password, salt, KEY_LENGTH)) as Buffer;
}
//#endregion

//#region Public API

/**
 * Encrypt a UTF-8 string with AES-256-GCM authenticated encryption.
 *
 * Each call generates a fresh random salt and IV — the same plaintext
 * encrypted twice with the same `encryptionKey` produces different
 * ciphertexts, which is the property you want for at-rest encryption.
 *
 * Output layout (base64-encoded): `salt(32) | iv(16) | authTag(16) | ciphertext(*)`.
 * The companion {@link decryptData} understands this layout.
 *
 * @param plaintext - UTF-8 string to encrypt.
 * @param encryptionKey - Caller-supplied secret. Treated as a password
 *   and stretched into a 256-bit AES key via scrypt; can be any length,
 *   though a high-entropy secret (≥ 32 bytes) is strongly preferred.
 *
 * @returns A self-contained base64 string. Store or transmit verbatim;
 *   the salt/IV are recovered on decryption.
 *
 * @throws From the underlying Node crypto primitives if `encryptionKey`
 *   is empty or scrypt fails. Failure surfaces as a rejected `Promise`,
 *   never a resolved error value.
 *
 * Draws from the platform CSPRNG (`randomBytes`) each call, so it is not
 * a pure function and its output is non-deterministic. There is no
 * `AbortSignal` hook — once awaited the scrypt work runs to completion.
 * Independent calls share no state and are safe to run concurrently.
 *
 * @compliance NIST 800-53 SC-28 (Protection of Information at Rest),
 *   SC-13 (Cryptographic Protection).
 *
 * @example
 * ```ts
 * const ct = await encryptData("user@example.com", process.env.PII_KEY!);
 * await db.users.update(id, { email: ct });
 * ```
 */
export async function encryptData(
	plaintext: string,
	encryptionKey: EncryptionKey,
): Promise<Ciphertext> {
	const salt = randomBytes(SALT_LENGTH);
	const key = await deriveKey(encryptionKey, salt);
	const iv = randomBytes(IV_LENGTH);

	const cipher = createCipheriv(ALGORITHM, key, iv);
	const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
	const authTag = cipher.getAuthTag();

	const combined = Buffer.concat([salt, iv, authTag, encrypted]);
	return CiphertextBrand.unsafe(combined.toString("base64"));
}

/**
 * Reverse {@link encryptData}. Verifies the GCM authentication tag
 * before returning plaintext — tampered ciphertexts throw.
 *
 * @param encryptedData - Base64 string produced by {@link encryptData}.
 * @param encryptionKey - Same key/password used to encrypt. Wrong keys
 *   throw an "Unsupported state or unable to authenticate data" error
 *   from Node — the authenticated tag failure is indistinguishable from
 *   tampering, by design.
 *
 * @returns The original UTF-8 plaintext.
 *
 * @throws Error if the tag does not verify (wrong key, modified
 *   ciphertext, truncated payload). Catch this and treat it as a
 *   security event, not a recoverable error. The rejection comes back
 *   as a rejected `Promise`. No `AbortSignal` is honoured; concurrent
 *   calls are independent and share no state.
 *
 * @example
 * ```ts
 * const plaintext = await decryptData(stored, process.env.PII_KEY!);
 * ```
 */
export async function decryptData(
	encryptedData: Ciphertext,
	encryptionKey: EncryptionKey,
): Promise<string> {
	const combined = Buffer.from(encryptedData, "base64");

	const salt = combined.subarray(0, SALT_LENGTH);
	const iv = combined.subarray(SALT_LENGTH, SALT_LENGTH + IV_LENGTH);
	const authTag = combined.subarray(
		SALT_LENGTH + IV_LENGTH,
		SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH,
	);
	const ciphertext = combined.subarray(SALT_LENGTH + IV_LENGTH + AUTH_TAG_LENGTH);

	const key = await deriveKey(encryptionKey, salt);

	const decipher = createDecipheriv(ALGORITHM, key, iv);
	decipher.setAuthTag(authTag);

	const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
	return decrypted.toString("utf8");
}

/**
 * Compute a SHA-256 digest of a UTF-8 string and return it as lowercase
 * hex.
 *
 * **Not for password storage.** SHA-256 is fast by design — use a
 * deliberately slow KDF (`bcrypt`, `argon2`, or `scrypt`) for
 * password-equivalent material. This helper is intended for
 * non-reversible identifiers, content hashes, and idempotency keys.
 *
 * @param data - UTF-8 input.
 * @returns 64-character lowercase hex digest.
 *
 * @example
 * ```ts
 * hashData("hello"); // → "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
 * ```
 */
export function hashData(data: string): Sha256Hex {
	return unsafeBrand<"Sha256Hex", string>(createHash("sha256").update(data).digest("hex"));
}

/**
 * Generate a cryptographically random hex token suitable for session
 * IDs, password-reset tokens, CSRF tokens, and similar single-use
 * secrets.
 *
 * @param length - Number of random *bytes* to draw as a {@link PositiveInt}
 *   (the returned hex string is twice as long). Default `32` ⇒ 64-char hex
 *   / 256 bits of entropy. Construct non-default lengths with `toPositiveInt`
 *   so zero-byte and negative lengths are unrepresentable.
 * @returns A {@link SecureToken}: lowercase hex string of length `length * 2`.
 *
 * @example
 * ```ts
 * import { toPositiveInt } from "@resq-systems/types";
 * generateSecureToken();                 // 64-char hex (256-bit entropy)
 * generateSecureToken(toPositiveInt(16)); // 32-char hex (128-bit entropy)
 * ```
 */
export function generateSecureToken(length: PositiveInt = toPositiveInt(32)): SecureToken {
	return unsafeBrand<"SecureToken", string>(randomBytes(length).toString("hex"));
}

/**
 * Mask an arbitrary PII string for safe logging — keeps the first two
 * and last two characters and replaces everything in between with
 * asterisks. Strings of length ≤ 4 are fully masked as `"****"`.
 *
 * @param data - Raw PII string.
 * @returns Masked representation safe for logs.
 *
 * @example
 * ```ts
 * maskPII("4242424242424242"); // → "42************42"
 * maskPII("AB12");              // → "****"
 * ```
 */
export function maskPII(data: string): Masked {
	if (data.length <= 4) {
		return unsafeBrand<"Masked", string>("****");
	}
	return unsafeBrand<"Masked", string>(
		`${data.slice(0, 2)}${"*".repeat(data.length - 4)}${data.slice(-2)}`,
	);
}

/**
 * Mask an email address while preserving the domain — useful for
 * deduplication and support workflows where the domain is non-PII but
 * the local part identifies the user.
 *
 * @param email - Full email. Falls back to {@link maskPII} if the input
 *   does not contain a valid `local@domain` shape.
 * @returns Masked email; e.g. `"j*****e@example.com"`.
 *
 * @example
 * ```ts
 * maskEmail("jane@example.com"); // → "j**e@example.com"
 * maskEmail("ab@example.com");   // → "**@example.com"
 * maskEmail("not-an-email");     // → "no********il" (maskPII fallback)
 * ```
 */
export function maskEmail(email: string): Masked {
	const parts = email.split("@");
	const local = parts[0];
	const domain = parts[1];
	if (!domain || !local) return maskPII(email);
	const maskedLocal =
		local.length > 2
			? `${local[0]}${"*".repeat(local.length - 2)}${local[local.length - 1]}`
			: "**";
	return unsafeBrand<"Masked", string>(`${maskedLocal}@${domain}`);
}

/**
 * Recursively shallow-copy an object, replacing any field whose key
 * contains a sensitive substring (case-insensitive) with `[REDACTED]`,
 * and masking string fields whose key contains `"email"` via
 * {@link maskEmail}.
 *
 * Designed for log structures — preserves shape so log queries continue
 * to work, but ensures secrets and identifiers don't leak. Use as a
 * defensive layer **before** writing structured log lines.
 *
 * @param obj - Object to sanitize. Original is not mutated.
 * @param sensitiveFields - Substring allow-list. Defaults to
 *   `["password", "passwordHash", "token", "secret",
 *   "twoFactorSecret", "apiKey"]`. Substrings match anywhere in the
 *   key, e.g. `"token"` matches `"refreshToken"` and `"id_token"`.
 *
 * @returns A new object with sensitive fields redacted and emails
 *   masked. Any non-null object value is recursed and comes back as a
 *   plain object keyed by its enumerable own properties — so arrays
 *   return as index-keyed objects (`["a"]` → `{ "0": "a" }`) and class
 *   instances / `Date`s lose their prototype. Only primitives, `null`,
 *   and `undefined` pass through unchanged.
 *
 *   Own keys named `__proto__` are kept as own keys of the result (the
 *   result's prototype is never replaced). Nesting deeper than 256 levels is
 *   replaced by the string `"[Truncated]"` rather than recursed into.
 *
 * @throws {RangeError} On a circular reference (an object that contains
 *   itself, directly or through descendants). Shared non-cyclic references
 *   are fine.
 *
 * @example
 * ```ts
 * sanitizeForLogging({
 *   id: 1,
 *   email: "u@x.com",
 *   apiKey: "sk-...",
 *   nested: { token: "..." },
 * });
 * // → { id: 1, email: "u@x.com" (masked), apiKey: "[REDACTED]", nested: { token: "[REDACTED]" } }
 * ```
 */
export function sanitizeForLogging(
	obj: Record<string, unknown>,
	sensitiveFields: string[] = [
		"password",
		"passwordHash",
		"token",
		"secret",
		"twoFactorSecret",
		"apiKey",
	],
): Record<string, unknown> {
	return sanitizeLevel(obj, sensitiveFields, new Set(), 0);
}

/** Nesting depth beyond which {@link sanitizeForLogging} emits a marker instead of recursing. */
const SANITIZE_MAX_DEPTH = 256;
/** Placeholder written in place of content nested past {@link SANITIZE_MAX_DEPTH}. */
const SANITIZE_TRUNCATED = "[Truncated]";

/**
 * Own-property assignment that is safe for attacker-controlled keys: a plain
 * `target[key] = v` with key `"__proto__"` invokes the prototype setter and drops the entry.
 */
function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	Object.defineProperty(target, key, {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	});
}

function sanitizeLevel(
	obj: Record<string, unknown>,
	sensitiveFields: string[],
	ancestors: Set<object>,
	depth: number,
): Record<string, unknown> {
	if (ancestors.has(obj)) {
		throw new RangeError("sanitizeForLogging: circular reference");
	}
	ancestors.add(obj);
	const sanitized: Record<string, unknown> = {};

	for (const [key, value] of Object.entries(obj)) {
		if (sensitiveFields.some((field) => key.toLowerCase().includes(field.toLowerCase()))) {
			setOwn(sanitized, key, "[REDACTED]");
		} else if (key.toLowerCase().includes("email") && typeof value === "string") {
			setOwn(sanitized, key, maskEmail(value));
		} else if (typeof value === "object" && value !== null) {
			setOwn(
				sanitized,
				key,
				depth + 1 >= SANITIZE_MAX_DEPTH
					? SANITIZE_TRUNCATED
					: sanitizeLevel(value as Record<string, unknown>, sensitiveFields, ancestors, depth + 1),
			);
		} else {
			setOwn(sanitized, key, value);
		}
	}

	ancestors.delete(obj);
	return sanitized;
}
//#endregion
