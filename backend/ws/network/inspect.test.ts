import { describe, expect, test } from 'bun:test';
import { parseTraceroute } from './traceroute';
import { parseCertTargets } from './certs';
import { parseMacWifiJson, parseNetshWifi, parseNmcliWifi } from './wifi';

describe('parseTraceroute', () => {
	test('reads named and numeric hops with timeouts kept', () => {
		const hops = parseTraceroute(
			[
				'traceroute to example.com (93.184.216.34), 20 hops max, 40 byte packets',
				' 1  gateway (192.168.0.1)  1.234 ms',
				' 2  *',
				' 3  93.184.216.34  11.5 ms'
			].join('\n'),
			'linux'
		);
		expect(hops).toHaveLength(3);
		expect(hops[0]).toMatchObject({ hop: 1, host: 'gateway', ip: '192.168.0.1', rttMs: 1.234 });
		expect(hops[1]).toMatchObject({ hop: 2, host: null, ip: null, timedOut: true });
		expect(hops[2]).toMatchObject({ hop: 3, host: '93.184.216.34', rttMs: 11.5 });
	});

	test('reads the Windows layout', () => {
		const hops = parseTraceroute(
			[
				'Tracing route to example.com over a maximum of 20 hops',
				'  1     2 ms     1 ms     1 ms  192.168.0.1',
				'  2     *        *        *     Request timed out.'
			].join('\n'),
			'win32'
		);
		expect(hops).toHaveLength(2);
		expect(hops[0]).toMatchObject({ hop: 1, ip: '192.168.0.1', rttMs: 2 });
		expect(hops[1]).toMatchObject({ hop: 2, timedOut: true });
	});
});

describe('parseMacWifiJson', () => {
	test('reads current SSID, band, channel, signal and security', () => {
		const report = parseMacWifiJson(
			JSON.stringify({
				SPAirPortDataType: [
					{
						spairport_airport_interfaces: [
							{
								_name: 'en0',
								spairport_status_information: 'spairport_status_connected',
								spairport_current_network_information: {
									_name: 'Home WiFi',
									spairport_network_bssid: 'aa:bb:cc:dd:ee:ff',
									spairport_network_channel: '36 (5GHz, 80MHz)',
									spairport_signal_noise: '-60 dBm / -95 dBm',
									spairport_network_rate: 866,
									spairport_security_mode: 'spairport_security_mode_wpa3_transition'
								}
							}
						]
					}
				]
			})
		);
		expect(report).toMatchObject({
			iface: 'en0',
			connected: true,
			ssid: 'Home WiFi',
			bssid: 'aa:bb:cc:dd:ee:ff',
			band: '5 GHz',
			channel: 36,
			rssiDbm: -60,
			noiseDbm: -95,
			phyRateMbps: 866,
			security: 'wpa3 transition'
		});
	});

	test('treats a redacted SSID as null rather than guessing', () => {
		const report = parseMacWifiJson(
			JSON.stringify({
				SPAirPortDataType: [
					{
						spairport_airport_interfaces: [
							{
								_name: 'en0',
								spairport_status_information: 'spairport_status_connected',
								spairport_current_network_information: { _name: '<redacted>' }
							}
						]
					}
				]
			})
		);
		expect(report.ssid).toBeNull();
		expect(report.connected).toBe(true);
	});
});

describe('parseNmcliWifi', () => {
	test('reads the in-use row', () => {
		const report = parseNmcliWifi(
			['*:Home\\:WiFi:AA\\:BB\\:CC\\:DD\\:EE\\:FF:149:5745 MHz:866 Mbit/s:WPA2'].join('\n')
		);
		expect(report).toMatchObject({
			connected: true,
			ssid: 'Home:WiFi',
			bssid: 'AA:BB:CC:DD:EE:FF',
			band: '5 GHz',
			channel: 149,
			frequencyMhz: 5745,
			phyRateMbps: 866,
			security: 'WPA2'
		});
	});
});

describe('parseNetshWifi', () => {
	test('reads the Windows fields and says when disconnected', () => {
		const connected = parseNetshWifi(
			[
				'    Name                   : Wi-Fi',
				'    State                  : connected',
				'    SSID                   : Home WiFi',
				'    BSSID                  : aa:bb:cc:dd:ee:ff',
				'    Channel                : 1',
				'    Receive Rate (Mbps)    : 144.4',
				'    Authentication         : WPA2-Personal'
			].join('\n')
		);
		expect(connected).toMatchObject({
			iface: 'Wi-Fi',
			connected: true,
			ssid: 'Home WiFi',
			band: '2.4 GHz',
			channel: 1,
			phyRateMbps: 144.4
		});
		const disconnected = parseNetshWifi('    State : disconnected');
		expect(disconnected.connected).toBe(false);
		expect(disconnected.error).toBeNull();
	});
});

describe('parseCertTargets', () => {
	test('splits lines and commas and caps the list', () => {
		expect(parseCertTargets('example.com, https://a.dev\n\nexample.org:8443')).toEqual([
			'example.com',
			'https://a.dev',
			'example.org:8443'
		]);
		expect(parseCertTargets('   ')).toEqual([]);
	});
});
