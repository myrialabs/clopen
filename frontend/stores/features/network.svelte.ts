/**
 * Network modal — which feature inside it is showing.
 *
 * The modal is the door, features are rooms: Diagnostics today, DNS/hosts or
 * an API client later. State lives here rather than in the modal so a command
 * palette entry can open the modal straight on a given feature.
 */

export type NetworkFeatureId =
	| 'diagnostics'
	| 'dns'
	| 'http'
	| 'ports'
	| 'ip'
	| 'arp'
	| 'whois'
	| 'ping'
	| 'speed'
	| 'interfaces'
	| 'lan-discovery'
	| 'traceroute'
	| 'wifi'
	| 'dhcp'
	| 'certificates';

interface NetworkState {
	activeFeature: NetworkFeatureId;
}

const state = $state<NetworkState>({
	activeFeature: 'diagnostics'
});

export const networkStore = {
	get activeFeature(): NetworkFeatureId {
		return state.activeFeature;
	},
	setActiveFeature(id: NetworkFeatureId): void {
		state.activeFeature = id;
	}
};
