/**
 * A spring worked out ahead of time.
 *
 * The positions are handed to the browser as keyframes, so the motion runs off
 * the main thread and stays smooth while the page is busy. It starts at the
 * speed the finger let go with, which is what makes a release feel like one
 * movement instead of a stop and a new start.
 */

/** Frames the positions are worked out for; the browser fills in between. */
const STEP = 1000 / 60;
/** How soon it gets there, in radians per second. Critically damped: it does not swing. */
const STIFFNESS = 17;
const LONGEST = 700;

export interface SpringMotion {
	/** Positions from start to end, evenly spread over `duration`. */
	positions: number[];
	/** Milliseconds. */
	duration: number;
}

/** From `from` to `to`, leaving at `velocity` px per ms (positive is towards larger values). */
export function springMotion(from: number, to: number, velocity = 0): SpringMotion {
	const distance = from - to;
	// A hard flick close to the end would shoot past it, and a sheet has nowhere to
	// go beyond its place. This is the fastest start that still only arrives.
	const speed = velocity * 1000;
	const fastest = STIFFNESS * Math.abs(distance);
	const towards = speed * distance < 0;
	const push = (towards ? Math.sign(speed) * Math.min(Math.abs(speed), fastest) : speed) + STIFFNESS * distance;
	const at = (ms: number) => to + (distance + push * (ms / 1000)) * Math.exp((-STIFFNESS * ms) / 1000);
	const positions = [from];
	for (let ms = STEP; ms < LONGEST; ms += STEP) {
		const position = at(ms);
		if (Math.abs(position - to) < 0.5 && Math.abs(at(ms + STEP) - to) < 0.5) break;
		positions.push(position);
	}
	positions.push(to);
	return { positions, duration: (positions.length - 1) * STEP };
}
