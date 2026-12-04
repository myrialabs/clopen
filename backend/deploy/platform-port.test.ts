import { afterEach, describe, expect, test } from 'bun:test';
import net from 'node:net';
import type { NetworkInterfaceInfo } from 'node:os';
import { networkAddress, openPassThrough, platformPort, type PortPassThrough } from './platform-port';
import { resolveAccess } from '$backend/auth/access';

function nic(address: string, family: 'IPv4' | 'IPv6', internal = false): NetworkInterfaceInfo {
	return { address, family, internal, netmask: '', mac: '00:00:00:00:00:00', cidr: null, scopeid: 0 } as NetworkInterfaceInfo;
}

const open: Array<{ close(): unknown }> = [];
afterEach(async () => {
	for (const item of open.splice(0)) await item.close();
});

function echoServer(hostname = '127.0.0.1') {
	const server = Bun.serve({
		port: 0,
		hostname,
		fetch(request, server) {
			if (server.upgrade(request)) return undefined;
			return new Response(`seen from ${server.requestIP(request)?.address}`);
		},
		websocket: { message(ws, message) { ws.send(`echo:${message}`); } }
	});
	open.push({ close: () => server.stop(true) });
	return server;
}

async function passThrough(targetHost: string, targetPort: number): Promise<PortPassThrough> {
	const forward = await openPassThrough({ port: 0, targetHost, targetPort });
	open.push(forward);
	return forward;
}

describe('the platform port', () => {
	test('is a valid port other than Clopen\'s own', () => {
		expect(platformPort(9141, '8080')).toBe(8080);
		expect(platformPort(9141, ' 10000 ')).toBe(10000);
		expect(platformPort(9141, '9141')).toBeNull();
		expect(platformPort(9141, undefined)).toBeNull();
		expect(platformPort(9141, '')).toBeNull();
		expect(platformPort(9141, 'abc')).toBeNull();
		expect(platformPort(9141, '0')).toBeNull();
		expect(platformPort(9141, '70000')).toBeNull();
		expect(platformPort(9141, '80.5')).toBeNull();
	});
});

describe('the address the pass-through reaches Clopen on', () => {
	test('is the machine\'s network address, IPv4 first', () => {
		expect(networkAddress({
			lo: [nic('127.0.0.1', 'IPv4', true), nic('::1', 'IPv6', true)],
			eth0: [nic('fd00::5', 'IPv6'), nic('172.17.0.2', 'IPv4')]
		})).toBe('172.17.0.2');
	});

	test('is never link-local', () => {
		expect(networkAddress({ eth0: [nic('169.254.3.4', 'IPv4'), nic('fe80::1', 'IPv6'), nic('fdaa::3', 'IPv6')] })).toBe('fdaa::3');
	});

	test('is none on a machine with loopback only', () => {
		expect(networkAddress({ lo: [nic('127.0.0.1', 'IPv4', true)] })).toBeNull();
	});
});

describe('the pass-through', () => {
	test('carries HTTP', async () => {
		const server = echoServer();
		const forward = await passThrough('127.0.0.1', server.port!);
		const response = await fetch(`http://127.0.0.1:${forward.port}/`);
		expect(await response.text()).toStartWith('seen from');
	});

	test('carries WebSockets', async () => {
		const server = echoServer();
		const forward = await passThrough('127.0.0.1', server.port!);
		const socket = new WebSocket(`ws://127.0.0.1:${forward.port}/`);
		const reply = await new Promise<string>((resolve, reject) => {
			socket.onopen = () => socket.send('hello');
			socket.onmessage = (event) => resolve(String(event.data));
			socket.onerror = () => reject(new Error('socket failed'));
		});
		socket.close();
		expect(reply).toBe('echo:hello');
	});

	test.skipIf(networkAddress() === null)('never reaches Clopen as a local browser', async () => {
		const server = echoServer('0.0.0.0');
		const forward = await passThrough(networkAddress()!, server.port!);
		const seen = (await (await fetch(`http://127.0.0.1:${forward.port}/`)).text()).replace('seen from ', '');
		const headers = new Headers({ host: `localhost:${forward.port}` });
		expect(resolveAccess(headers, seen).local).toBe(false);
	});

	test('waits for a port the previous process is still letting go of', async () => {
		const holder = net.createServer();
		await new Promise<void>((resolve) => holder.listen(0, '::', resolve));
		const port = (holder.address() as net.AddressInfo).port;
		setTimeout(() => holder.close(), 300);
		const server = echoServer();
		const forward = await openPassThrough({ port, targetHost: '127.0.0.1', targetPort: server.port!, waitMs: 5_000 });
		open.push(forward);
		expect(forward.port).toBe(port);
	});

	test('gives up on a port that stays taken', async () => {
		const holder = net.createServer();
		await new Promise<void>((resolve) => holder.listen(0, '::', resolve));
		open.push({ close: () => new Promise<void>((resolve) => holder.close(() => resolve())) });
		const port = (holder.address() as net.AddressInfo).port;
		await expect(openPassThrough({ port, targetHost: '127.0.0.1', targetPort: 1, waitMs: 300 })).rejects.toThrow();
	});
});
