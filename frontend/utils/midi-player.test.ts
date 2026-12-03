import { describe, expect, test } from 'bun:test';
import { parseMidi } from './midi-player';

function varLength(value: number): number[] {
	const out = [value & 0x7f];
	let rest = value >> 7;
	while (rest) {
		out.unshift((rest & 0x7f) | 0x80);
		rest >>= 7;
	}
	return out;
}

/** A format-0 file with one track made of `events` (delta-prefixed bytes). */
function smf(events: number[], ticksPerQuarter = 96): ArrayBuffer {
	const track = [...events, 0, 0xff, 0x2f, 0x00];
	const bytes = [
		...[0x4d, 0x54, 0x68, 0x64], 0, 0, 0, 6, 0, 0, 0, 1, ticksPerQuarter >> 8, ticksPerQuarter & 0xff,
		...[0x4d, 0x54, 0x72, 0x6b], (track.length >>> 24) & 0xff, (track.length >>> 16) & 0xff, (track.length >>> 8) & 0xff, track.length & 0xff,
		...track
	];
	return new Uint8Array(bytes).buffer;
}

describe('parseMidi', () => {
	test('reads notes at the default tempo of 120 bpm', () => {
		// C4 for one quarter note, then E4 for one quarter note.
		const midi = parseMidi(smf([0, 0x90, 60, 100, ...varLength(96), 0x80, 60, 0, 0, 0x90, 64, 64, ...varLength(96), 0x80, 64, 0]));
		expect(midi.notes.map((note) => [note.pitch, note.time, note.duration])).toEqual([
			[60, 0, 0.5],
			[64, 0.5, 0.5]
		]);
		expect(midi.notes[0].velocity).toBeCloseTo(100 / 127);
		expect(midi.duration).toBe(1);
	});

	test('follows tempo changes and running status', () => {
		// 60 bpm (1 s per quarter), then a note-on and a running-status note-off (velocity 0).
		const midi = parseMidi(smf([0, 0xff, 0x51, 3, 0x0f, 0x42, 0x40, 0, 0x90, 67, 90, ...varLength(96), 67, 0]));
		expect(midi.notes).toHaveLength(1);
		expect(midi.notes[0].duration).toBe(1);
	});

	test('keeps the program and channel each note was played with', () => {
		const midi = parseMidi(smf([0, 0xc1, 40, 0, 0x91, 50, 80, ...varLength(48), 0x81, 50, 0]));
		expect(midi.notes[0]).toMatchObject({ channel: 1, program: 40, pitch: 50 });
	});

	test('rejects bytes that are not a MIDI file', () => {
		expect(() => parseMidi(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]).buffer)).toThrow();
	});
});
