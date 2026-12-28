/**
 * Best-effort device type for a neighbour entry.
 *
 * No active probing here: only the reverse-DNS hostname and the MAC's OUI
 * vendor are evidence. Both are guesses — randomised MACs and generic names
 * (e.g. "iPhone" vs "iPad" both Apple; a Dell box that is really a desktop)
 * cannot be told apart reliably. When neither source can tell, the kind is
 * `unknown` rather than hidden, so every entry still carries a label.
 */

import type { DeviceKind } from '$shared/types/network';

/** Hostname patterns, most specific first. */
const HOSTNAME_RULES: [DeviceKind, RegExp][] = [
	[
		'tv',
		/\b(apple-?tv|android-?tv|google-?tv|fire-?tv|chromecast|bravia|webostv|smart-?tv|roku|nvidia-?shield|tv)\b/
	],
	['console', /\b(playstation|ps[345]|xbox|nintendo)\b/],
	['tablet', /\b(ipad|galaxy-?tab|pixel-?tablet|matepad|mediapad|tablet)\b/],
	[
		'phone',
		/\b(iphone|ipod|android|pixel|redmi|poco|galaxy|xiaomi|mi-?phone|oneplus|oppo|vivo|realme|infinix|tecno|itel|honor|huawei|moto|nokia|zte|alcatel|wiko|meizu|nubia|sharp|blackberry|advan|polytron|evercoss|smartfren|smartphone)\b/
	],
	['watch', /\b(apple-?watch|galaxy-?watch|watch|garmin|fitbit)\b/],
	['printer', /\b(printer|epson[0-9a-z-]*|brother|canon|xerox|laserjet|deskjet|officejet|pixma)\b/],
	['camera', /\b(camera|ipcam|ipc-?[a-z0-9]|cctv|hikvision|dahua|reolink|wyze|doorbell)\b/],
	['speaker', /\b(speaker|sonos|homepod|alexa|echo|soundbar|jbl|bose|harman|google-home)\b/],
	['router', /\b(router|gateway|openwrt|fritz|archer|orbi|deco|eero|nest-?wifi|unifi|edgerouter|routeros)\b/],
	[
		'laptop',
		/\b(laptop|notebook|thinkpad|ideapad|legion|macbook|surface|chromebook|elitebook|probook)\b/
	],
	[
		'desktop',
		/\b(desktop|imac|mac-?mini|mac-?studio|mac-?pro|workstation|thinkcentre|optiplex)\b/
	],
	['server', /\b(server|proxmox|truenas|unraid|nas|diskstation|qnap|raspberry-?pi)\b/],
	['iot', /\b(esp[_-]?8266|esp[_-]?32|esp_|tuya|shelly|aqara|tasmota|smart-?plug|smart-?bulb)\b/]
];

/**
 * Vendors whose OUI says what the box is, not just who built it. Vendors that
 * ship several device classes (Apple, Google, Sony, NVIDIA) are deliberately
 * omitted — hostname has to decide. Phone makers are mapped to `phone` as a
 * likely default when no hostname overrides it.
 */
const VENDOR_RULES: Record<string, DeviceKind> = {
	OPPO: 'phone',
	vivo: 'phone',
	realme: 'phone',
	Xiaomi: 'phone',
	Samsung: 'phone',
	Huawei: 'phone',
	Google: 'phone',
	OnePlus: 'phone',
	Infinix: 'phone',
	TECNO: 'phone',
	itel: 'phone',
	HONOR: 'phone',
	Motorola: 'phone',
	Nokia: 'phone',
	ZTE: 'phone',
	Brother: 'printer',
	Canon: 'printer',
	Epson: 'printer',
	Xerox: 'printer',
	Hikvision: 'camera',
	Dahua: 'camera',
	Axis: 'camera',
	Reolink: 'camera',
	Ring: 'camera',
	Wyze: 'camera',
	GoPro: 'camera',
	DJI: 'camera',
	Roku: 'tv',
	'LG Electronics': 'tv',
	Sony: 'tv',
	Panasonic: 'tv',
	TCL: 'tv',
	Bose: 'speaker',
	JBL: 'speaker',
	Sonos: 'speaker',
	Harman: 'speaker',
	Amazon: 'speaker',
	Fitbit: 'watch',
	Garmin: 'watch',
	QNAP: 'server',
	Synology: 'server',
	Supermicro: 'server',
	'Raspberry Pi': 'server',
	ARRIS: 'router',
	Cisco: 'router',
	'D-Link': 'router',
	Linksys: 'router',
	NETGEAR: 'router',
	ASUS: 'router',
	'TP-Link': 'router',
	Ubiquiti: 'router',
	Zyxel: 'router',
	Tenda: 'router',
	Totolink: 'router',
	Mercusys: 'router',
	TRENDnet: 'router',
	Buffalo: 'router',
	Edimax: 'router',
	Ruckus: 'router',
	Sagemcom: 'router',
	Sercomm: 'router',
	Arcadyan: 'router',
	Technicolor: 'router',
	CommScope: 'router',
	FiberHome: 'router',
	Dell: 'computer',
	Lenovo: 'computer',
	MSI: 'computer',
	HP: 'computer',
	Intel: 'computer',
	Realtek: 'computer',
	VMware: 'computer',
	Parallels: 'computer',
	Nintendo: 'console',
	Microsoft: 'console',
	Espressif: 'iot',
	Shelly: 'iot',
	Aqara: 'iot',
	Tuya: 'iot',
	Ecobee: 'iot'
};

export function classifyDevice(hostname: string | null, vendor: string | null): DeviceKind {
	const normalized = hostname?.trim().toLowerCase().replace(/\.$/, '');
	if (normalized) {
		for (const [kind, pattern] of HOSTNAME_RULES) {
			if (pattern.test(normalized)) return kind;
		}
	}
	if (vendor) {
		const byVendor = VENDOR_RULES[vendor];
		if (byVendor) return byVendor;
	}
	return 'unknown';
}
