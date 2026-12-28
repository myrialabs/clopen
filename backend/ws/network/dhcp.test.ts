import { describe, expect, test } from 'bun:test';
import { parseIpconfigPacket, parseResolvConf, parseScutilDns } from './dhcp';

const PACKET = [
	'op = BOOTREPLY',
	'yiaddr = 192.168.0.101',
	'options:',
	'dhcp_message_type (uint8): ACK 0x5',
	'server_identifier (ip): 192.168.0.1',
	'lease_time (uint32): 0x15180',
	'subnet_mask (ip): 255.255.255.0',
	'router (ip_mult): {192.168.0.1}',
	'domain_name_server (ip_mult): {192.168.0.1, 8.8.8.8}',
	'domain_name_search (string): lan home.arpa',
	'end (none):'
].join('\n');

describe('parseIpconfigPacket', () => {
	test('reads address, lease, router, DNS and search domains', () => {
		const lease = parseIpconfigPacket(PACKET, 'en0');
		expect(lease).toMatchObject({
			iface: 'en0',
			ipAddress: '192.168.0.101',
			subnetMask: '255.255.255.0',
			router: '192.168.0.1',
			dnsServers: ['192.168.0.1', '8.8.8.8'],
			domainSearch: ['lan', 'home.arpa'],
			leaseSeconds: 86400,
			leaseType: 'ACK',
			serverIdentifier: '192.168.0.1'
		});
	});

	test('returns null when the interface has no DHCP packet', () => {
		expect(parseIpconfigPacket('DHCP packet not found')).toBeNull();
	});
});

describe('parseResolvConf', () => {
	test('collects nameservers and search domains, ignoring comments', () => {
		const parsed = parseResolvConf(
			['# comment', 'nameserver 192.168.0.1', 'nameserver 1.1.1.1', 'search lan home.arpa', ''].join(
				'\n'
			)
		);
		expect(parsed).toEqual({ dns: ['192.168.0.1', '1.1.1.1'], search: ['lan', 'home.arpa'] });
	});
});

describe('parseScutilDns', () => {
	test('reads resolver blocks with nameservers, domain and order', () => {
		const entries = parseScutilDns(
			[
				'DNS configuration',
				'',
				'resolver #1',
				'  nameserver[0] : 192.168.0.1',
				'  if_index : 11 (en0)',
				'',
				'resolver #2',
				'  domain   : local',
				'  search domain[0] : lan',
				'  order    : 300000',
				''
			].join('\n')
		);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({
			order: 0,
			domain: null,
			nameservers: ['192.168.0.1'],
			searchDomains: []
		});
		expect(entries[1]).toMatchObject({
			order: 300000,
			domain: 'local',
			nameservers: [],
			searchDomains: ['lan']
		});
	});
});
