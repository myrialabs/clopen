/**
 * The one shape every Open Code MCP entry takes.
 *
 * Open Code 2 reads `mcp.servers.<name>` in its native shape. Two fields are
 * load-bearing rather than cosmetic:
 *
 * - `codemode: false` — Open Code 2 otherwise hides every MCP tool behind its
 *   Code Mode `execute` tool, where the model calls them as JavaScript. Clopen
 *   renders, permits and denies MCP tools by name (`<server>_<tool>`), and a
 *   tool reached through `execute` has none: the chat would show a script
 *   instead of the browser or the question it drove.
 * - `timeout.execution` — a tool call may wait on the user (AskUserQuestion
 *   through the bridge, a browser waiting for a sign-in), so the call must not
 *   time out on Open Code's default.
 */

import { MCP_TOOL_CALL_TIMEOUT_MS } from './constants';

export interface OpenCodeMcpServerConfig {
	type: 'remote';
	url: string;
	headers?: Record<string, string>;
	codemode: false;
	timeout: { execution: number };
}

export function openCodeRemoteServer(url: string, headers?: Record<string, string>): OpenCodeMcpServerConfig {
	return {
		type: 'remote',
		url,
		...(headers && { headers }),
		codemode: false,
		timeout: { execution: MCP_TOOL_CALL_TIMEOUT_MS }
	};
}
