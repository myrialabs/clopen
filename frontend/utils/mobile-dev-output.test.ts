import { describe, expect, test } from 'bun:test';
import { appendMobileDevOutput, flutterDevToolsUrl } from './mobile-dev-output';
import { clampFloatingPosition } from './floating-panel';

describe('Mobile Dev output and floating controls', () => {
	test('bounds retained output even when individual chunks are large', () => {
		const first = [{ sequence: 1, data: 'a'.repeat(400_000) }];
		const next = appendMobileDevOutput(first, [{ sequence: 2, data: 'b'.repeat(400_000) }]);
		expect(next.map((chunk) => chunk.sequence)).toEqual([2]);
		expect(appendMobileDevOutput([], [{ sequence: 3, data: 'c'.repeat(700_000) }])[0].data.length).toBe(512 * 1024);
		expect(first[0].data.length).toBe(400_000);
	});

	test('retains order and limits the number of output chunks', () => {
		const chunks = Array.from({ length: 1_100 }, (_, sequence) => ({ sequence, data: 'x' }));
		const output = appendMobileDevOutput([], chunks);
		expect(output).toHaveLength(1_000);
		expect(output[0].sequence).toBe(100);
		expect(output.at(-1)?.sequence).toBe(1_099);
	});

	test('accepts only local HTTP DevTools URLs with a VM service parameter', () => {
		const message = 'The Flutter DevTools debugger and profiler is available at: ';
		expect(flutterDevToolsUrl(`${message}http://127.0.0.1:9100/?uri=ws%3A%2F%2Flocalhost`)).toContain(
			'http://127.0.0.1:9100/'
		);
		expect(flutterDevToolsUrl(`${message}https://example.com/?uri=private`)).toBeNull();
		expect(flutterDevToolsUrl(`${message}http://localhost:9100/`)).toBeNull();
	});

	test('keeps a previously dragged panel reachable after the viewport shrinks', () => {
		expect(
			clampFloatingPosition({ left: 900, top: 700 }, { width: 366, height: 300 }, { width: 390, height: 600 })
		).toEqual({ left: 16, top: 292 });
		expect(
			clampFloatingPosition({ left: -100, top: 0 }, { width: 52, height: 260 }, { width: 390, height: 400, top: 100 })
		).toEqual({ left: 8, top: 108 });
	});
});
