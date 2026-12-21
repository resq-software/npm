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
 * @fileoverview Generic FIFO queue backed by a singly-linked list for O(1)
 * enqueue and dequeue.
 *
 * @module @resq-systems/dsa/queue
 */

/**
 * A cell in the queue's singly-linked chain. Exposed because {@link Queue}
 * fields reference it, but callers rarely construct one directly.
 */
export interface QueueNode<T> {
	/** The next node toward the back of the queue, or `null` at the tail. */
	next: QueueNode<T> | null;
	/** The stored element, held by reference. */
	value: T;
}

/**
 * A generic FIFO (First In, First Out) queue data structure.
 * Implements queue operations using a linked list for efficient O(1) enqueue and dequeue.
 *
 * @template T - The type of elements stored in the queue.
 */
export class Queue<T> {
	private firstItem: QueueNode<T> | null = null;
	private lastItem: QueueNode<T> | null = null;
	private size = 0;

	/** @returns The number of items currently in the queue. */
	public getSize(): number {
		return this.size;
	}

	/** @returns `true` if the queue contains no items. */
	public isEmpty(): boolean {
		return this.size === 0;
	}

	/**
	 * Append an item to the back of the queue. O(1).
	 *
	 * @param item - Value to store. The queue does not copy or freeze it.
	 */
	public enqueue(item: T): void {
		const newItem: QueueNode<T> = { next: null, value: item };

		if (this.isEmpty()) {
			this.firstItem = newItem;
			this.lastItem = newItem;
		} else {
			if (this.lastItem) {
				this.lastItem.next = newItem;
			}
			this.lastItem = newItem;
		}

		this.size += 1;
	}

	/**
	 * Remove and return the item at the front of the queue. O(1).
	 *
	 * @returns The dequeued value, or `null` if the queue is empty.
	 */
	public dequeue(): T | null {
		let removedItem: T | null = null;

		if (!this.isEmpty() && this.firstItem) {
			removedItem = this.firstItem.value;
			this.firstItem = this.firstItem.next;
			this.size -= 1;
			// Drop the tail pointer too so a drained queue retains no dequeued node.
			if (this.firstItem === null) this.lastItem = null;
		}

		return removedItem;
	}
}
