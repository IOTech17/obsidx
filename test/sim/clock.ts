/**
 * Device clock (§10 "horloges décalées"): the scheduler's true time plus a
 * per-device skew. `sleep` is a scheduler timer, so it is an interleaving
 * point and never uses a real timer.
 */

import type { Clock } from "../../src/sync/types";
import type { ActorRef, Sched } from "./scheduler";

export class FakeClock implements Clock {
	constructor(
		private readonly sched: Sched,
		private readonly actor: () => ActorRef,
		/** Device time − true time, ms (e.g. ±10 min, ±1 h). Can be changed mid-run. */
		public skewMs = 0,
	) {}

	now(): number {
		return this.sched.now + this.skewMs;
	}

	sleep(ms: number): Promise<void> {
		return this.sched.sleep(this.actor(), ms);
	}
}
