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
 * @fileoverview Schema builders for common response envelopes: a paginated list
 * ({@link createPaginatedSchema}) and a success/data envelope
 * ({@link createApiResponseSchema}), ready to pass as a fetcher `schema`.
 *
 * @module @resq-systems/http/schemas
 */

import { Schema } from "effect";

/**
 * Build a paginated-list schema:
 *
 * ```
 * { data: T[], pagination: { page, pageSize, total, totalPages } }
 * ```
 *
 * Pass to `options.schema` to validate paginated endpoints in a
 * single declarative call.
 *
 * @typeParam S - Item schema. Any schema is accepted (including one typed only as
 * `Schema.Schema<T>`, as before). The result is typed from the argument: a service-free
 * `Schema.Codec<T, E>` yields a result usable with `Schema.decodeUnknown*` and the fetcher
 * `schema` option, while a bare `Schema.Schema<T>` keeps its erased encoded/services types.
 * The earlier explicit form, `createPaginatedSchema<Item>(ItemSchema)`, still type-checks
 * through a compatibility overload.
 *
 * @example
 * ```ts
 * const Page = createPaginatedSchema(UserSchema);
 * const page = yield* get("/api/users?page=1", { schema: Page });
 * ```
 */
export function createPaginatedSchema<S extends Schema.Top>(itemSchema: S): PaginatedSchema<S>;
export function createPaginatedSchema<T>(
	itemSchema: Schema.Schema<T>,
): PaginatedSchema<Schema.Schema<T>>;
export function createPaginatedSchema(itemSchema: Schema.Top): PaginatedSchema<Schema.Top> {
	return buildPaginatedSchema(itemSchema);
}

const buildPaginatedSchema = <S extends Schema.Top>(itemSchema: S) =>
	Schema.Struct({
		data: Schema.Array(itemSchema),
		pagination: Schema.Struct({
			page: Schema.Number,
			pageSize: Schema.Number,
			total: Schema.Number,
			totalPages: Schema.Number,
		}),
	});

/** Schema returned by {@link createPaginatedSchema} for an item schema `S`. */
export type PaginatedSchema<S extends Schema.Top> = ReturnType<typeof buildPaginatedSchema<S>>;

/**
 * Build an envelope schema:
 *
 * ```
 * { success: boolean, data: T, message?: string, errors?: string[] }
 * ```
 *
 * Use as the response schema for endpoints that wrap their payload
 * in a uniform success/error envelope.
 *
 * @typeParam S - Data schema. Any schema is accepted (including one typed only as
 * `Schema.Schema<T>`, as before). The result is typed from the argument: a service-free
 * `Schema.Codec<T, E>` yields a result usable with `Schema.decodeUnknown*` and the fetcher
 * `schema` option, while a bare `Schema.Schema<T>` keeps its erased encoded/services types.
 * The earlier explicit form, `createApiResponseSchema<User>(UserSchema)`, still type-checks
 * through a compatibility overload.
 */
export function createApiResponseSchema<S extends Schema.Top>(dataSchema: S): ApiResponseSchema<S>;
export function createApiResponseSchema<T>(
	dataSchema: Schema.Schema<T>,
): ApiResponseSchema<Schema.Schema<T>>;
export function createApiResponseSchema(dataSchema: Schema.Top): ApiResponseSchema<Schema.Top> {
	return buildApiResponseSchema(dataSchema);
}

const buildApiResponseSchema = <S extends Schema.Top>(dataSchema: S) =>
	Schema.Struct({
		success: Schema.Boolean,
		data: dataSchema,
		message: Schema.optional(Schema.String),
		errors: Schema.optional(Schema.Array(Schema.String)),
	});

/** Schema returned by {@link createApiResponseSchema} for a data schema `S`. */
export type ApiResponseSchema<S extends Schema.Top> = ReturnType<typeof buildApiResponseSchema<S>>;
