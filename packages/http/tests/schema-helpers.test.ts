/*
 * Copyright 2026 ResQ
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

import { Schema } from "effect";
import { describe, expect, expectTypeOf, it } from "vitest";
import { createApiResponseSchema, createPaginatedSchema } from "../src/index.js";

const Item = Schema.Struct({ id: Schema.Number });
// A value typed only as Schema.Schema<T>, as accepted on master.
const Erased: Schema.Schema<{ readonly id: number }> = Item;
// A codec whose encoded side differs from its type.
const FromString = Schema.NumberFromString;

const page = (data: unknown) => ({
	data,
	pagination: { page: 1, pageSize: 1, total: 1, totalPages: 1 },
});

describe("schema helper input contract (non-breaking)", () => {
	it("accepts a value typed only as Schema.Schema<T>", () => {
		const paged = createPaginatedSchema(Erased);
		const envelope = createApiResponseSchema(Erased);
		expectTypeOf(paged).not.toBeAny();
		expectTypeOf(envelope).not.toBeAny();
		expect(paged).toBeDefined();
		expect(envelope).toBeDefined();
	});

	it("types a service-free codec result for Schema.decodeUnknown*", () => {
		const paged = createPaginatedSchema(FromString);
		const decoded = Schema.decodeUnknownSync(paged)(page(["7"]));
		expectTypeOf(decoded.data).toEqualTypeOf<ReadonlyArray<number>>();
		expect(decoded.data).toEqual([7]);

		const envelope = createApiResponseSchema(Item);
		const out = Schema.decodeUnknownSync(envelope)({ success: true, data: { id: 1 } });
		expectTypeOf(out.data).toEqualTypeOf<{ readonly id: number }>();
	});

	it("keeps the earlier explicit type-argument form compiling", () => {
		type ItemType = { readonly id: number };
		const paged = createPaginatedSchema<ItemType>(Item);
		const pagedErased = createPaginatedSchema<ItemType>(Erased);
		const envelope = createApiResponseSchema<ItemType>(Item);
		expectTypeOf<Schema.Schema.Type<typeof paged>["data"]>().toEqualTypeOf<
			ReadonlyArray<ItemType>
		>();
		expectTypeOf<Schema.Schema.Type<typeof pagedErased>["data"]>().toEqualTypeOf<
			ReadonlyArray<ItemType>
		>();
		expectTypeOf<Schema.Schema.Type<typeof envelope>["data"]>().toEqualTypeOf<ItemType>();
		expect(Schema.decodeUnknownSync(Item)({ id: 2 })).toEqual({ id: 2 });
	});

	it("rejects non-schema arguments", () => {
		// @ts-expect-error a plain object is not a schema
		createPaginatedSchema({});
		// @ts-expect-error a plain object is not a schema
		createApiResponseSchema({});
		// @ts-expect-error the explicit type does not match the schema
		createPaginatedSchema<{ readonly name: string }>(Item);
		expect(true).toBe(true);
	});
});
