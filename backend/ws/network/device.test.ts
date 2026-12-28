import { describe, expect, test } from 'bun:test';
import { classifyDevice } from './device';

describe('classifyDevice', () => {
	test('reads common device names from the hostname', () => {
		expect(classifyDevice('iPhone-15.local', null)).toBe('phone');
		expect(classifyDevice('Galaxy-Tab-S9', 'Samsung')).toBe('tablet');
		expect(classifyDevice('MacBook-Pro', 'Apple')).toBe('laptop');
		expect(classifyDevice('DESKTOP-AB12CD', 'Dell')).toBe('desktop');
		expect(classifyDevice('LivingRoom-TV', null)).toBe('tv');
		expect(classifyDevice('EPSON1234', null)).toBe('printer');
	});

	test('prefers the hostname over an ambiguous vendor', () => {
		expect(classifyDevice('iPad', 'Apple')).toBe('tablet');
		expect(classifyDevice('MacBook-Air', 'Apple')).toBe('laptop');
		expect(classifyDevice('bravia-4k', 'Sony')).toBe('tv');
	});

	test('falls back to unambiguous vendors', () => {
		expect(classifyDevice(null, 'OPPO')).toBe('phone');
		expect(classifyDevice(null, 'Xiaomi')).toBe('phone');
		expect(classifyDevice(null, 'Samsung')).toBe('phone');
		expect(classifyDevice(null, 'Hikvision')).toBe('camera');
		expect(classifyDevice(null, 'NETGEAR')).toBe('router');
		expect(classifyDevice(null, 'Synology')).toBe('server');
		expect(classifyDevice(null, 'HP')).toBe('computer');
		expect(classifyDevice(null, 'Infinix')).toBe('phone');
		expect(classifyDevice(null, 'TECNO')).toBe('phone');
		expect(classifyDevice(null, 'itel')).toBe('phone');
		expect(classifyDevice(null, 'ZTE')).toBe('phone');
	});

	test('prefers a hostname that contradicts the vendor default', () => {
		expect(classifyDevice('Galaxy-Tab-S9', 'Samsung')).toBe('tablet');
		expect(classifyDevice('LivingRoom-TV', 'Samsung')).toBe('tv');
	});

	test('labels unidentifiable entries as unknown', () => {
		expect(classifyDevice(null, 'Apple')).toBe('unknown');
		expect(classifyDevice('unknown-box', null)).toBe('unknown');
		expect(classifyDevice(null, null)).toBe('unknown');
	});
});
