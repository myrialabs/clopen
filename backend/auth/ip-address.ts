/** Strip an IPv4-mapped IPv6 prefix (`::ffff:127.0.0.1`). */
export function plainIp(ip: string): string {
	const lower = ip.trim().toLowerCase();
	return lower.startsWith('::ffff:') && lower.includes('.') ? lower.slice(7) : lower;
}
