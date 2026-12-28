/**
 * Certificate inspector — expiry, trust and the presented chain for several
 * targets in one pass.
 *
 * Each target gets its own bounded handshake (5s), and targets run a few at a
 * time so a long list cannot hang the panel. Trust is reported, not enforced:
 * `rejectUnauthorized: false` lets the handshake finish so the certificate and
 * its chain can be read even when the machine's CA store would refuse it.
 */

import { connect as tlsConnect, type PeerCertificate, type TLSSocket } from 'node:tls';
import type { CertChainItem, CertCheckEntry, CertCheckStatus, CertificatesReport } from '$shared/types/network';
import { parseNetworkTarget } from '$shared/utils/network-target';
import { describeError } from './probe';

const TLS_TIMEOUT_MS = 5000;
const MAX_TARGETS = 12;
const CONCURRENCY = 4;

export function parseCertTargets(raw: string): string[] {
	return raw
		.split(/[\n,;]+/)
		.map((entry) => entry.trim())
		.filter(Boolean)
		.slice(0, MAX_TARGETS);
}

export async function checkCertificates(rawTargets: string): Promise<CertificatesReport> {
	const started = performance.now();
	const targets = parseCertTargets(rawTargets);
	if (targets.length === 0) {
		return { entries: [], ok: 0, warn: 0, fail: 0, ms: 0, error: 'Enter at least one host or URL' };
	}
	const entries: CertCheckEntry[] = new Array(targets.length);
	let cursor = 0;
	async function worker(): Promise<void> {
		while (cursor < targets.length) {
			const index = cursor++;
			entries[index] = await checkCertificate(targets[index]);
		}
	}
	await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()));
	return {
		entries,
		ok: entries.filter((entry) => entry.status === 'ok').length,
		warn: entries.filter((entry) => entry.status === 'warn').length,
		fail: entries.filter((entry) => entry.status === 'fail').length,
		ms: Math.round(performance.now() - started),
		error: null
	};
}

function firstText(value: string | string[] | null | undefined): string | null {
	if (Array.isArray(value)) return value[0] ?? null;
	return value ?? null;
}

function splitSan(subjectAltName: string | undefined): string[] {
	if (!subjectAltName) return [];
	return subjectAltName
		.split(',')
		.map((entry) => entry.trim().replace(/^DNS:/, ''))
		.filter(Boolean);
}

function isIpLiteral(host: string): boolean {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.includes(':');
}

function daysUntil(value: string | null): number | null {
	if (!value) return null;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return null;
	return Math.floor((date.getTime() - Date.now()) / 86_400_000);
}

// Node types PeerCertificate without issuerCertificate; `true` fills it in.
type DetailedPeerCertificate = PeerCertificate & { issuerCertificate?: DetailedPeerCertificate };

function buildChain(leaf: DetailedPeerCertificate): CertChainItem[] {
	const chain: CertChainItem[] = [];
	const seen = new Set<string>();
	let cert: DetailedPeerCertificate | undefined = leaf;
	while (cert && chain.length < 10) {
		const fingerprint = cert.fingerprint256 ?? '';
		if (fingerprint && seen.has(fingerprint)) break;
		if (fingerprint) seen.add(fingerprint);
		const validTo = cert.valid_to ? new Date(cert.valid_to).toISOString() : null;
		chain.push({
			subject: firstText(cert.subject?.CN) ?? firstText(cert.subject?.O),
			issuer: firstText(cert.issuer?.CN) ?? firstText(cert.issuer?.O),
			validFrom: cert.valid_from ? new Date(cert.valid_from).toISOString() : null,
			validTo,
			daysRemaining: daysUntil(validTo),
			isCA: Boolean(cert.ca)
		});
		const next: DetailedPeerCertificate | undefined = cert.issuerCertificate;
		if (!next || next === cert) break;
		cert = next;
	}
	return chain;
}

function errorEntry(target: string, host: string, port: number, error: string, started: number): CertCheckEntry {
	return {
		target,
		host,
		port,
		status: 'error',
		subject: null,
		issuer: null,
		validFrom: null,
		validTo: null,
		daysRemaining: null,
		protocol: null,
		san: [],
		trusted: false,
		chain: [],
		ms: Math.round(performance.now() - started),
		error
	};
}

export function checkCertificate(target: string): Promise<CertCheckEntry> {
	const started = performance.now();
	const parsed = parseNetworkTarget(target);
	if (!parsed.ok) {
		return Promise.resolve(errorEntry(target, target, 443, parsed.error, started));
	}
	const host = parsed.host;
	const port = parsed.port ?? 443;

	return new Promise((resolve) => {
		let settled = false;
		let socket: TLSSocket | null = null;
		const finish = (entry: CertCheckEntry): void => {
			if (settled) return;
			settled = true;
			socket?.destroy();
			resolve(entry);
		};

		try {
			const sock = tlsConnect(
				{
					host,
					port,
					servername: isIpLiteral(host) ? undefined : host,
					rejectUnauthorized: false
				},
				() => {
					try {
						const cert = sock.getPeerCertificate(true) as DetailedPeerCertificate;
						const validTo = cert.valid_to ? new Date(cert.valid_to).toISOString() : null;
						const daysRemaining = daysUntil(validTo);
						const trusted = sock.authorized;
						let status: CertCheckStatus = 'ok';
						if (daysRemaining !== null && daysRemaining < 0) status = 'fail';
						else if (!trusted || (daysRemaining !== null && daysRemaining <= 14)) status = 'warn';
						finish({
							target: target.trim(),
							host,
							port,
							status,
							subject: firstText(cert.subject?.CN) ?? firstText(cert.subject?.O),
							issuer: firstText(cert.issuer?.O) ?? firstText(cert.issuer?.CN),
							validFrom: cert.valid_from ? new Date(cert.valid_from).toISOString() : null,
							validTo,
							daysRemaining,
							protocol: sock.getProtocol() ?? null,
							san: splitSan(cert.subjectaltname),
							trusted,
							chain: buildChain(cert),
							ms: Math.round(performance.now() - started),
							error: trusted ? null : 'Not trusted by this machine\u2019s CA store'
						});
					} catch (error) {
						finish(errorEntry(target, host, port, describeError(error), started));
					}
				}
			);
			socket = sock;
			sock.setTimeout(TLS_TIMEOUT_MS, () =>
				finish(errorEntry(target, host, port, 'Handshake timed out', started))
			);
			sock.on('error', (error: Error) => {
				const code = (error as { code?: string }).code ?? '';
				const plaintext = code.includes('WRONG_VERSION_NUMBER') || code === 'EPROTO';
				finish(
					errorEntry(
						target,
						host,
						port,
						plaintext ? `${port} is served without TLS` : describeError(error),
						started
					)
				);
			});
		} catch (error) {
			finish(errorEntry(target, host, port, describeError(error), started));
		}
	});
}
