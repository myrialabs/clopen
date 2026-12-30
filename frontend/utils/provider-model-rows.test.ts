import { describe, expect, test } from 'bun:test';
import { mergeFetchedModels, newModelRow, rowsFromOptions, rowsToOptions } from './provider-model-rows';

describe('provider model rows', () => {
	test('a new row shows the default limits', () => {
		expect(newModelRow()).toMatchObject({ context: 128000, output: 16384 });
	});

	test('an emptied limit is saved as the default', () => {
		const options = JSON.parse(rowsToOptions([{ ...newModelRow('a'), context: null, output: null }, newModelRow()]));
		expect(options).toEqual({ models: ['a'], modelLimits: { a: { context: 128000, output: 16384 } } });
	});

	test('survive saving and opening again', () => {
		const rows = [{ code: 'a', alias: 'A', hidden: true, context: 1000, output: 200 }, newModelRow('b')];
		expect(rowsFromOptions(rowsToOptions(rows))).toEqual(rows);
	});

	test('read the older provider-wide limits', () => {
		expect(rowsFromOptions('{"models":["a"],"contextLimit":9000}')[0]).toMatchObject({ context: 9000, output: 16384 });
	});

	test('fetching keeps what was filled in and adds the rest', () => {
		const mine = { code: 'a', alias: 'Mine', hidden: true, context: 5000, output: 100 };
		const merged = mergeFetchedModels(
			[mine, newModelRow('b'), newModelRow('typed'), newModelRow()],
			[{ id: 'c' }, { id: 'a', context: 9000 }, { id: 'b', context: 7000 }]
		);
		expect(merged).toEqual([mine, newModelRow('b', 7000), newModelRow('typed'), newModelRow('c')]);
	});
});
