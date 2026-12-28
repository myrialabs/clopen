/**
 * The network tools that sit beside diagnostics in the Network modal.
 *
 * Same rule as a diagnostic report: a result describes ONE run against a
 * target the user typed, so nothing is stored and nothing carries an id. A
 * tool that could not answer says so in `error` instead of returning an empty
 * list that reads like "nothing there".
 */

export type DnsRecordType = 'A' | 'AAAA' | 'MX' | 'TXT' | 'NS' | 'CNAME' | 'SRV';

export interface DnsRecord {
	type: DnsRecordType;
	/** Already formatted for reading: MX/SRV carry their priority in front. */
	value: string;
}

export interface DnsRecordsReport {
	host: string;
	type: DnsRecordType;
	records: DnsRecord[];
	ms: number;
	error: string | null;
}

/** Best-effort CDN match from the CNAME chain, with the name that matched. */
export interface DnsCdnHint {
	provider: string;
	evidence: string;
}

/** Every common record in one run, plus the alias chain and a CDN hint. */
export interface DnsResolveReport {
	host: string;
	/** Resolved A and AAAA addresses, v4 first. */
	addresses: string[];
	/** Empty when the host is not an alias; otherwise starts with the host. */
	cnameChain: string[];
	cdn: DnsCdnHint | null;
	records: DnsRecord[];
	ms: number;
	error: string | null;
}

/** One request in a redirect chain, kept so the hops are visible, not implied. */
export interface HttpHop {
	url: string;
	status: number;
	location: string | null;
	ms: number;
}

export interface HttpHeader {
	name: string;
	value: string;
}

/** `info` marks an observation that is not a flaw on its own. */
export type HttpHeaderStatus = 'ok' | 'warn' | 'missing' | 'info';

/** Core headers every site should send; extended ones depend on the context. */
export type HttpHeaderGroup = 'core' | 'extended';

/** One security header the final response did or did not send. */
export interface HttpSecurityHeader {
	name: string;
	present: boolean;
	value: string | null;
	status: HttpHeaderStatus;
	note: string;
	group: HttpHeaderGroup;
}

/** A technology guess with where it came from — never a bare claim. */
export interface HttpTechHint {
	name: string;
	/** Header or cookie name that gave it away. */
	source: string;
}

/** Flags parsed from one Set-Cookie header, plus what is missing. */
export interface HttpCookieFlag {
	name: string;
	secure: boolean;
	httpOnly: boolean;
	sameSite: string | null;
	issues: string[];
}

export interface HttpReport {
	/** What was asked for, before any scheme defaulting. */
	url: string;
	finalUrl: string;
	/** 0 when the request never produced a response. */
	status: number;
	statusText: string;
	hops: HttpHop[];
	headers: HttpHeader[];
	securityHeaders: HttpSecurityHeader[];
	techHints: HttpTechHint[];
	cookies: HttpCookieFlag[];
	/** Declared Content-Length, or the bytes actually read when none was sent. */
	bytes: number | null;
	totalMs: number;
	error: string | null;
}

export interface PortScanEntry {
	port: number;
	/** Conventional service name, or null when the port has none. */
	service: string | null;
	open: boolean;
	/** Connect time, only for an open port. */
	ms: number | null;
	/** Why a closed port looks closed: refused, timed out, unreachable. */
	reason: string | null;
}

export interface PortScanReport {
	host: string;
	scanned: number;
	openPorts: number[];
	/** Every scanned port, in the order scanned, so closed ones stay visible. */
	entries: PortScanEntry[];
	ms: number;
	error: string | null;
}

/**
 * Whether an address is already taken, and how that was decided.
 *
 * `unknown` is a real answer, not a failure: a host behind a firewall can be
 * silent to every probe, and calling that "free" would hand the user a
 * duplicate address with a straight face.
 */
export type IpUsage = 'in-use' | 'free' | 'unknown';

export interface LanIpEntry {
	ip: string;
	usage: IpUsage;
	/** Neighbour-table evidence, only for an address on an attached segment. */
	mac: string | null;
	/** Reverse-DNS name when the resolver has one. */
	hostname: string | null;
	/** Vendor from the MAC's OUI prefix, or null when unknown/random. */
	vendor: string | null;
	/** What answered — `icmp`, `arp`, `tcp:445`. Empty when nothing did. */
	evidence: string[];
	/** True when this machine sits on the same segment, so ARP can answer. */
	local: boolean;
	ms: number | null;
}

export interface LanIpScanReport {
	/** What was typed, echoed back so the report says what ran. */
	spec: string;
	scanned: number;
	entries: LanIpEntry[];
	inUse: string[];
	free: string[];
	unknown: string[];
	ms: number;
	error: string | null;
}

/** One attached or explicitly routed network the machine can scan. */
export interface LanSegment {
	name: string;
	/** This machine's source address or route interface address. */
	address: string;
	netmask: string;
	/** `192.168.0.0/24` — ready to feed straight back into a check. */
	cidr: string;
	source: 'interface' | 'route';
	nextHop: string | null;
}

/** Rough device category inferred from a hostname and MAC vendor. */
export type DeviceKind =
	| 'phone'
	| 'tablet'
	| 'laptop'
	| 'desktop'
	| 'computer'
	| 'tv'
	| 'console'
	| 'printer'
	| 'router'
	| 'camera'
	| 'watch'
	| 'speaker'
	| 'server'
	| 'iot'
	| 'unknown';

/** One address this machine has an ARP/neighbour entry for. */
export interface NeighbourEntry {
	ip: string;
	mac: string;
	/** Reverse-DNS name when the resolver has one. */
	hostname: string | null;
	/** Vendor from the MAC's OUI prefix, or null when unknown/random. */
	vendor: string | null;
	/** Best-effort category from hostname/vendor; `unknown` when it cannot tell. */
	deviceType: DeviceKind;
	/** True when the address sits on a segment this machine is attached to. */
	local: boolean;
}

export interface NeighbourReport {
	entries: NeighbourEntry[];
	ms: number;
	error: string | null;
}

/** One local network interface, as the OS reports it. */
export interface InterfaceEntry {
	name: string;
	family: string;
	address: string;
	netmask: string;
	cidr: string | null;
	mac: string | null;
	internal: boolean;
}

export interface InterfacesReport {
	interfaces: InterfaceEntry[];
	defaultGateway: string | null;
	publicIp: string | null;
	publicError: string | null;
	ms: number;
	error: string | null;
}

export type WhoisKind = 'ip' | 'domain' | 'asn';

export interface WhoisField {
	label: string;
	value: string;
}

export interface WhoisEntity {
	role: string;
	name: string;
}

/** One published contact address, with the entity role that published it. */
export interface WhoisEmail {
	address: string;
	role: string;
}

export interface WhoisReport {
	query: string;
	kind: WhoisKind;
	title: string | null;
	fields: WhoisField[];
	entities: WhoisEntity[];
	/** Contact addresses from the registry vCards, deduplicated. */
	emails: WhoisEmail[];
	nameservers: string[];
	statuses: string[];
	link: string | null;
	ms: number;
	error: string | null;
}

/** One measured phase of a speed test. */
export interface SpeedPhase {
	/** Megabits per second, null when nothing could be measured. */
	mbps: number | null;
	bytes: number;
	ms: number;
	error: string | null;
}

/** Live reading while a speed phase is still moving bytes. */
export interface SpeedProgress {
	phase: 'download' | 'upload';
	/** Throughput of everything moved so far in this phase. */
	mbps: number | null;
	bytes: number;
	ms: number;
}

export interface SpeedLatencyReport {
	/** Median round trip of the probes, null when none answered. */
	latencyMs: number | null;
	/** Mean gap between consecutive probes — instability, not throughput. */
	jitterMs: number | null;
	/** Every probe that answered, in order. */
	samples: number[];
	/** Cloudflare edge that answered the trace, e.g. `CGK`. */
	server: string | null;
	/** Readable edge name, e.g. `Jakarta (CGK)`; null when unknown. */
	serverName: string | null;
	/** Country code of this machine's public address. */
	location: string | null;
	/** City inferred from the public address, when available. */
	city: string | null;
	/** ISP domain inferred from reverse DNS or Cloudflare organization metadata. */
	isp: string | null;
	publicIp: string | null;
	ms: number;
	error: string | null;
}

/** One ping attempt; the monitor builds its history out of these. */
export interface PingReport {
	host: string;
	alive: boolean;
	rttMs: number | null;
	ms: number;
	error: string | null;
}

/** One row in the continuous ping monitor, stamped by the browser. */
export interface PingSample {
	at: number;
	alive: boolean;
	rttMs: number | null;
	error: string | null;
}

/** One host found while sweeping the local subnet. */
export interface LanDiscoveryEntry {
	ip: string;
	mac: string | null;
	hostname: string | null;
	vendor: string | null;
	deviceType: DeviceKind;
	latencyMs: number | null;
	/** `up` answered ICMP; `arp-only` only showed up in the neighbour table. */
	status: 'up' | 'arp-only';
}

export interface LanDiscoveryProgress {
	done: number;
	total: number;
	/** Addresses that answered so far, so a run reports progress and a count. */
	found: number;
}

export interface LanDiscoveryReport {
	/** The subnet that was swept, e.g. `192.168.0.0/24`. */
	subnet: string | null;
	scanned: number;
	entries: LanDiscoveryEntry[];
	ms: number;
	error: string | null;
}

/** One router hop as traceroute reported it. */
export interface TracerouteHop {
	hop: number;
	host: string | null;
	ip: string | null;
	/** One representative round trip for the hop, null on timeout. */
	rttMs: number | null;
	timedOut: boolean;
}

export interface TracerouteReport {
	target: string;
	host: string;
	hops: TracerouteHop[];
	ms: number;
	error: string | null;
}

/** Current Wi-Fi link facts as the OS reports them. */
export interface WifiReport {
	iface: string | null;
	connected: boolean;
	ssid: string | null;
	bssid: string | null;
	band: string | null;
	channel: number | null;
	frequencyMhz: number | null;
	rssiDbm: number | null;
	noiseDbm: number | null;
	phyRateMbps: number | null;
	security: string | null;
	ms: number;
	error: string | null;
}

/** DHCP facts learned for one local interface. */
export interface DhcpLease {
	iface: string | null;
	ipAddress: string | null;
	subnetMask: string | null;
	router: string | null;
	dnsServers: string[];
	domainSearch: string[];
	leaseSeconds: number | null;
	leaseType: string | null;
	serverIdentifier: string | null;
}

export interface ResolverEntry {
	order: number;
	domain: string | null;
	nameservers: string[];
	searchDomains: string[];
}

export interface DhcpResolverReport {
	leases: DhcpLease[];
	resolvConfDns: string[];
	resolvConfSearch: string[];
	resolverOrder: ResolverEntry[];
	apipa: boolean;
	notes: string[];
	ms: number;
	error: string | null;
}

/** One certificate in the presented chain, leaf first. */
export interface CertChainItem {
	subject: string | null;
	issuer: string | null;
	validFrom: string | null;
	validTo: string | null;
	daysRemaining: number | null;
	isCA: boolean;
}

export type CertCheckStatus = 'ok' | 'warn' | 'fail' | 'error';

export interface CertCheckEntry {
	target: string;
	host: string;
	port: number;
	status: CertCheckStatus;
	subject: string | null;
	issuer: string | null;
	validFrom: string | null;
	validTo: string | null;
	daysRemaining: number | null;
	protocol: string | null;
	san: string[];
	trusted: boolean;
	chain: CertChainItem[];
	ms: number;
	error: string | null;
}

export interface CertificatesReport {
	entries: CertCheckEntry[];
	ok: number;
	warn: number;
	fail: number;
	ms: number;
	error: string | null;
}
