import type { MobileFlutterRunOutput } from '$shared/types/mobile-dev';
import { cleanTerminalOutput } from './terminal-formatter';

export function appendMobileDevOutput(
	current: MobileFlutterRunOutput[],
	incoming: MobileFlutterRunOutput[]
): MobileFlutterRunOutput[] {
	const output = [...current, ...incoming].slice(-1_000);
	let characters = output.reduce((total, chunk) => total + chunk.data.length, 0);
	while (characters > 512 * 1024 && output.length > 1) characters -= output.shift()!.data.length;
	if (output[0]?.data.length > 512 * 1024) output[0] = { ...output[0], data: output[0].data.slice(-512 * 1024) };
	return output;
}

export function flutterDevToolsUrl(output: string): string | null {
	const match = cleanTerminalOutput(output).match(
		/Flutter DevTools debugger and profiler[\s\S]{0,240}?available at:\s*(https?:\/\/[^\s]+)/i
	);
	const candidate = match?.[1]?.replace(/[),.;]+$/, '');
	if (!candidate) return null;
	try {
		const url = new URL(candidate);
		return url.protocol === 'http:' &&
			['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) &&
			url.searchParams.has('uri')
			? url.toString()
			: null;
	} catch {
		return null;
	}
}
