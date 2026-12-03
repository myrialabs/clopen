/**
 * Plays a Standard MIDI File in the browser, so a .mid preview can be heard
 * and not only read. File Viewer shows a MIDI file's tracks and notes but has
 * no sound; a General MIDI sound bank would weigh more than the rest of the
 * preview, so the notes are played on a small Web Audio synth: one voice per
 * note, an instrument's family picking its waveform, percussion as short
 * noise bursts. It sounds like a sketch of the piece, which is what a preview
 * needs.
 */

export interface MidiNote {
	/** Start, in seconds from the beginning. */
	time: number;
	duration: number;
	/** MIDI note number, 60 = middle C. */
	pitch: number;
	/** 0–1. */
	velocity: number;
	channel: number;
	/** General MIDI program (0–127) in force on the channel when the note began. */
	program: number;
}

export interface ParsedMidi {
	notes: MidiNote[];
	/** Seconds until the last note ends. */
	duration: number;
}

interface TimedEvent {
	tick: number;
	/** Order within a tick across tracks: tempo first, note-offs before note-ons. */
	order: number;
	apply: (state: ParseState) => void;
}

interface ParseState {
	tick: number;
	seconds: number;
	secondsPerTick: number;
	programs: number[];
	open: Map<number, { time: number; velocity: number; program: number }[]>;
	notes: MidiNote[];
}

const DEFAULT_TEMPO = 500_000; // µs per quarter note: 120 bpm

function readVarLength(bytes: Uint8Array, offset: number): [number, number] {
	let value = 0;
	let position = offset;
	for (let index = 0; index < 4 && position < bytes.length; index++) {
		const byte = bytes[position++];
		value = (value << 7) | (byte & 0x7f);
		if ((byte & 0x80) === 0) break;
	}
	return [value, position];
}

function text(bytes: Uint8Array, offset: number, length: number): string {
	return String.fromCharCode(...bytes.subarray(offset, offset + length));
}

/** Read a Standard MIDI File (format 0 or 1). Throws on anything else. */
export function parseMidi(buffer: ArrayBuffer): ParsedMidi {
	const bytes = new Uint8Array(buffer);
	const view = new DataView(buffer);
	if (bytes.length < 14 || text(bytes, 0, 4) !== 'MThd') throw new Error('Not a MIDI file');
	const headerLength = view.getUint32(4);
	const trackCount = view.getUint16(10);
	const division = view.getUint16(12);
	if (division & 0x8000) throw new Error('SMPTE-timed MIDI files are not supported');
	const ticksPerQuarter = division || 96;

	const events: TimedEvent[] = [];
	let offset = 8 + headerLength;
	for (let track = 0; track < trackCount && offset + 8 <= bytes.length; track++) {
		const length = view.getUint32(offset + 4);
		const isTrack = text(bytes, offset, 4) === 'MTrk';
		let position = offset + 8;
		const end = Math.min(bytes.length, position + length);
		offset = end;
		if (!isTrack) continue;
		let tick = 0;
		let running = 0;
		while (position < end) {
			const [delta, afterDelta] = readVarLength(bytes, position);
			position = afterDelta;
			tick += delta;
			let status = bytes[position];
			if (status < 0x80) {
				status = running;
			} else {
				position++;
				if (status < 0xf0) running = status;
			}
			if (status === 0xff) {
				const type = bytes[position++];
				const [metaLength, afterLength] = readVarLength(bytes, position);
				position = afterLength;
				if (type === 0x51 && metaLength === 3) {
					const tempo = (bytes[position] << 16) | (bytes[position + 1] << 8) | bytes[position + 2];
					events.push({ tick, order: 0, apply: (state) => (state.secondsPerTick = tempo / 1e6 / ticksPerQuarter) });
				}
				position += metaLength;
				if (type === 0x2f) break;
				continue;
			}
			if (status === 0xf0 || status === 0xf7) {
				const [sysexLength, afterLength] = readVarLength(bytes, position);
				position = afterLength + sysexLength;
				continue;
			}
			const kind = status & 0xf0;
			const channel = status & 0x0f;
			const first = bytes[position];
			const twoBytes = kind !== 0xc0 && kind !== 0xd0;
			const second = twoBytes ? bytes[position + 1] : 0;
			position += twoBytes ? 2 : 1;
			if (kind === 0xc0) {
				events.push({ tick, order: 1, apply: (state) => (state.programs[channel] = first) });
			} else if (kind === 0x90 && second > 0) {
				events.push({
					tick,
					order: 3,
					apply: (state) => {
						const key = channel * 128 + first;
						const stack = state.open.get(key) ?? [];
						stack.push({ time: state.seconds, velocity: second / 127, program: state.programs[channel] });
						state.open.set(key, stack);
					}
				});
			} else if (kind === 0x80 || kind === 0x90) {
				events.push({
					tick,
					order: 2,
					apply: (state) => {
						const started = state.open.get(channel * 128 + first)?.shift();
						if (!started) return;
						state.notes.push({
							time: started.time,
							duration: Math.max(0.02, state.seconds - started.time),
							pitch: first,
							velocity: started.velocity,
							channel,
							program: started.program
						});
					}
				});
			}
		}
	}

	events.sort((a, b) => a.tick - b.tick || a.order - b.order);
	const state: ParseState = {
		tick: 0,
		seconds: 0,
		secondsPerTick: DEFAULT_TEMPO / 1e6 / ticksPerQuarter,
		programs: new Array(16).fill(0),
		open: new Map(),
		notes: []
	};
	for (const event of events) {
		state.seconds += (event.tick - state.tick) * state.secondsPerTick;
		state.tick = event.tick;
		event.apply(state);
	}
	// Notes never released ring for half a second.
	for (const [key, stack] of state.open) {
		for (const started of stack) {
			state.notes.push({ time: started.time, duration: 0.5, pitch: key % 128, velocity: started.velocity, channel: Math.floor(key / 128), program: started.program });
		}
	}
	state.notes.sort((a, b) => a.time - b.time);
	const duration = state.notes.reduce((longest, note) => Math.max(longest, note.time + note.duration), 0);
	return { notes: state.notes, duration };
}

/** A waveform that suggests the General MIDI family a program belongs to. */
function waveFor(program: number): OscillatorType {
	if (program < 8) return 'triangle'; // pianos
	if (program < 24) return 'sine'; // chromatic percussion, organs
	if (program < 40) return 'sawtooth'; // guitars, basses
	if (program < 56) return 'sawtooth'; // strings, ensembles
	if (program < 80) return 'square'; // brass, reeds, pipes
	return 'triangle';
}

const PERCUSSION_CHANNEL = 9;
/** How far ahead notes are handed to the audio clock. */
const LOOKAHEAD = 1.5;
const TICK_MS = 250;

export interface MidiPlayback {
	stop(): void;
}

/**
 * Start playing `midi` from the beginning. `onEnd` runs once when it finishes
 * on its own, not when stopped.
 */
export function playMidi(midi: ParsedMidi, onEnd?: () => void): MidiPlayback {
	const context = new AudioContext();
	const master = context.createGain();
	master.gain.value = 0.25;
	master.connect(context.destination);
	const noise = context.createBuffer(1, Math.floor(context.sampleRate * 0.2), context.sampleRate);
	const samples = noise.getChannelData(0);
	for (let index = 0; index < samples.length; index++) samples[index] = Math.random() * 2 - 1;

	const start = context.currentTime + 0.1;
	let next = 0;
	let stopped = false;

	const schedule = (note: MidiNote) => {
		const at = start + note.time;
		const gain = context.createGain();
		gain.connect(master);
		if (note.channel === PERCUSSION_CHANNEL) {
			const burst = context.createBufferSource();
			burst.buffer = noise;
			gain.gain.setValueAtTime(note.velocity * 0.6, at);
			gain.gain.exponentialRampToValueAtTime(0.001, at + 0.12);
			burst.connect(gain);
			burst.start(at);
			burst.stop(at + 0.15);
			return;
		}
		const voice = context.createOscillator();
		voice.type = waveFor(note.program);
		voice.frequency.value = 440 * Math.pow(2, (note.pitch - 69) / 12);
		const peak = note.velocity * (voice.type === 'square' || voice.type === 'sawtooth' ? 0.12 : 0.25);
		const release = at + note.duration;
		gain.gain.setValueAtTime(0, at);
		gain.gain.linearRampToValueAtTime(peak, at + 0.01);
		gain.gain.setTargetAtTime(peak * 0.6, at + 0.01, 0.2);
		gain.gain.setTargetAtTime(0, release, 0.05);
		voice.connect(gain);
		voice.start(at);
		voice.stop(release + 0.3);
	};

	const pump = () => {
		if (stopped) return;
		const horizon = context.currentTime - start + LOOKAHEAD;
		while (next < midi.notes.length && midi.notes[next].time < horizon) schedule(midi.notes[next++]);
		if (context.currentTime - start > midi.duration + 0.3) {
			stop();
			onEnd?.();
		}
	};
	const timer = setInterval(pump, TICK_MS);
	pump();

	function stop() {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		void context.close();
	}
	return { stop };
}
