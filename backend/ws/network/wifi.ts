/**
 * Wi-Fi info — the current wireless link as this machine sees it.
 *
 * SSID/BSSID may be redacted by the OS unless the app has location permission;
 * that is reported as null, never replaced with a guess. Linux/Windows signal
 * strength is a percentage, not dBm, so RSSI stays null there.
 */

import type { WifiReport } from '$shared/types/network';
import { captureCommand, describeError } from './probe';

const COMMAND_TIMEOUT_MS = 6000;

export async function checkWifi(): Promise<WifiReport> {
	const started = performance.now();
	const base: WifiReport = {
		iface: null,
		connected: false,
		ssid: null,
		bssid: null,
		band: null,
		channel: null,
		frequencyMhz: null,
		rssiDbm: null,
		noiseDbm: null,
		phyRateMbps: null,
		security: null,
		ms: 0,
		error: null
	};
	try {
		if (process.platform === 'darwin') {
			const result = await captureCommand(
				['system_profiler', 'SPAirPortDataType', '-json'],
				COMMAND_TIMEOUT_MS
			);
			if (result.timedOut) {
				return { ...base, ms: elapsed(started), error: 'Wi-Fi lookup timed out' };
			}
			const parsed = parseMacWifiJson(result.output);
			return { ...parsed, ms: elapsed(started) };
		}
		if (process.platform === 'win32') {
			const result = await captureCommand(['netsh', 'wlan', 'show', 'interfaces'], COMMAND_TIMEOUT_MS);
			if (result.timedOut) {
				return { ...base, ms: elapsed(started), error: 'Wi-Fi lookup timed out' };
			}
			const parsed = parseNetshWifi(result.output);
			return { ...parsed, ms: elapsed(started) };
		}
		const result = await captureCommand(
			[
				'nmcli',
				'-t',
				'-f',
				'IN-USE,SSID,BSSID,CHAN,FREQ,RATE,SECURITY',
				'dev',
				'wifi'
			],
			COMMAND_TIMEOUT_MS
		);
		if (result.timedOut) {
			return { ...base, ms: elapsed(started), error: 'Wi-Fi lookup timed out' };
		}
		const parsed = parseNmcliWifi(result.output);
		return { ...parsed, ms: elapsed(started) };
	} catch (error) {
		return { ...base, ms: elapsed(started), error: describeError(error) };
	}
}

function elapsed(started: number): number {
	return Math.round(performance.now() - started);
}

function bandFromChannel(channel: number | null): string | null {
	if (channel === null) return null;
	if (channel >= 1 && channel <= 14) return '2.4 GHz';
	if (channel >= 32) return channel >= 181 ? '6 GHz' : '5 GHz';
	return null;
}

function parseSignalNoise(raw: unknown): { rssi: number | null; noise: number | null } {
	if (typeof raw !== 'string') return { rssi: null, noise: null };
	const numbers = [...raw.matchAll(/(-?\d+)\s*dBm/gi)].map((match) => Number(match[1]));
	return { rssi: numbers[0] ?? null, noise: numbers[1] ?? null };
}

function parseChannel(raw: unknown): { channel: number | null; band: string | null } {
	if (typeof raw !== 'string') return { channel: null, band: null };
	const channel = /^\s*(\d+)/.exec(raw);
	const band = /\b(2\.?4?|5|6)\s*GHz\b/i.exec(raw)?.[1];
	return {
		channel: channel ? Number(channel[1]) : null,
		band: band ? (band.replace('.', '') === '24' ? '2.4 GHz' : `${band} GHz`) : null
	};
}

interface MacInterface {
	_name?: string;
	spairport_status_information?: string;
	spairport_current_network_information?: Record<string, unknown>;
}

export function parseMacWifiJson(output: string): Omit<WifiReport, 'ms'> {
	const empty: Omit<WifiReport, 'ms'> = {
		iface: null,
		connected: false,
		ssid: null,
		bssid: null,
		band: null,
		channel: null,
		frequencyMhz: null,
		rssiDbm: null,
		noiseDbm: null,
		phyRateMbps: null,
		security: null,
		error: null
	};
	let data: { SPAirPortDataType?: { spairport_airport_interfaces?: MacInterface[] }[] };
	try {
		data = JSON.parse(output);
	} catch {
		return { ...empty, error: 'Could not read Wi-Fi information' };
	}
	const interfaces = data.SPAirPortDataType?.[0]?.spairport_airport_interfaces ?? [];
	const wireless =
		interfaces.find((entry) => entry.spairport_status_information === 'spairport_status_connected') ??
		interfaces.find((entry) => entry._name && /^en\d+$/.test(entry._name));
	if (!wireless) return { ...empty, error: 'No Wi-Fi interface found' };

	const info = wireless.spairport_current_network_information ?? {};
	const rawName = typeof info._name === 'string' ? info._name.trim() : '';
	const ssid = rawName && !/^<redacted>$/i.test(rawName) ? rawName : null;
	const rawBssid = typeof info.spairport_network_bssid === 'string' ? info.spairport_network_bssid : null;
	const { channel, band } = parseChannel(info.spairport_network_channel);
	const { rssi, noise } = parseSignalNoise(info.spairport_signal_noise);
	const rate = Number(info.spairport_network_rate);
	const securityRaw =
		typeof info.spairport_security_mode === 'string' ? info.spairport_security_mode : null;
	const security = securityRaw?.replace(/^spairport_security_mode_/, '').replace(/_/g, ' ') ?? null;
	const connected = wireless.spairport_status_information === 'spairport_status_connected' || ssid !== null;

	return {
		iface: wireless._name ?? null,
		connected,
		ssid,
		bssid: rawBssid,
		band: band ?? bandFromChannel(channel),
		channel,
		frequencyMhz: null,
		rssiDbm: rssi,
		noiseDbm: noise,
		phyRateMbps: Number.isFinite(rate) && rate > 0 ? rate : null,
		security,
		error: null
	};
}

function splitNmcli(line: string): string[] {
	const parts: string[] = [];
	let current = '';
	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		if (char === '\\' && i + 1 < line.length) {
			current += line[i + 1];
			i += 1;
		} else if (char === ':') {
			parts.push(current);
			current = '';
		} else {
			current += char;
		}
	}
	parts.push(current);
	return parts;
}

export function parseNmcliWifi(output: string): Omit<WifiReport, 'ms'> {
	const empty: Omit<WifiReport, 'ms'> = {
		iface: null,
		connected: false,
		ssid: null,
		bssid: null,
		band: null,
		channel: null,
		frequencyMhz: null,
		rssiDbm: null,
		noiseDbm: null,
		phyRateMbps: null,
		security: null,
		error: null
	};
	const line = output
		.split('\n')
		.map((entry) => entry.trim())
		.find((entry) => entry.startsWith('*:') || entry.startsWith('yes:'));
	if (!line) return { ...empty };
	const [, ssid, bssid, chan, freq, rate, security] = splitNmcli(line);
	const channelNumber = Number(chan);
	const frequencyMatch = /(\d+(?:\.\d+)?)/.exec(freq ?? '');
	const frequency = frequencyMatch ? Number(frequencyMatch[1]) : NaN;
	const rateMatch = /(\d+(?:\.\d+)?)/.exec(rate ?? '');
	return {
		iface: null,
		connected: true,
		ssid: ssid || null,
		bssid: bssid || null,
		band: bandFromChannel(Number.isFinite(channelNumber) ? channelNumber : null),
		channel: Number.isFinite(channelNumber) ? channelNumber : null,
		frequencyMhz: Number.isFinite(frequency) && frequency > 0 ? frequency : null,
		rssiDbm: null,
		noiseDbm: null,
		phyRateMbps: rateMatch ? Number(rateMatch[1]) : null,
		security: security || null,
		error: null
	};
}

function parseNetshWifiFields(output: string): Map<string, string> {
	const fields = new Map<string, string>();
	for (const line of output.split('\n')) {
		const match = /^\s*([^:]+?)\s*:\s*(.*?)\s*$/.exec(line);
		if (match) fields.set(match[1].toLowerCase().replace(/\s*\([^)]*\)$/, ''), match[2]);
	}
	return fields;
}

export function parseNetshWifi(output: string): Omit<WifiReport, 'ms'> {
	const fields = parseNetshWifiFields(output);
	const state = fields.get('state') ?? '';
	const ssid = fields.get('ssid') ?? null;
	const connected = /connected/i.test(state) && !/disconnected/i.test(state) && ssid !== null;
	const channelNumber = Number(fields.get('channel'));
	const rateText = fields.get('receive rate') ?? fields.get('transmit rate') ?? '';
	const rate = /(\d+(?:\.\d+)?)/.exec(rateText);
	return {
		iface: fields.get('name') ?? null,
		connected,
		ssid,
		bssid: fields.get('bssid') ?? null,
		band: bandFromChannel(Number.isFinite(channelNumber) ? channelNumber : null),
		channel: Number.isFinite(channelNumber) ? channelNumber : null,
		frequencyMhz: null,
		rssiDbm: null,
		noiseDbm: null,
		phyRateMbps: rate ? Number(rate[1]) : null,
		security: fields.get('authentication') ?? null,
		error: null
	};
}
