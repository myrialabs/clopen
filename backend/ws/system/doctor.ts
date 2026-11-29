/**
 * Settings → Machine → Health: `clopen doctor`, run by the server on itself
 * (backend/deploy/doctor.ts).
 */

import { t } from 'elysia';
import { createRouter } from '$shared/utils/ws-server';
import { readRuntimeInfo } from '$shared/utils/runtime-info';
import { runDoctor } from '$backend/deploy/doctor';
import { tunnelRequested } from '$backend/auth/recovery';
import { findPublicOrigin, getClopenPublicPort } from '$backend/tunnel/public-origin';
import { SERVER_ENV } from '$backend/utils/env';

export const doctorHandler = createRouter()
	.http('system:doctor', {
		data: t.Object({
			// The address this browser uses: when it is public, it is the one to test.
			origin: t.Optional(t.String())
		}),
		response: t.Object({
			checks: t.Array(t.Object({
				id: t.String(),
				status: t.Union([t.Literal('ok'), t.Literal('warn'), t.Literal('fail'), t.Literal('info')]),
				title: t.String(),
				detail: t.String(),
				fix: t.Optional(t.String())
			}))
		})
	}, async ({ data }) => {
		const info = readRuntimeInfo(SERVER_ENV.DATA_DIR);
		const publicUrls = new Set<string>();
		const found = findPublicOrigin(data.origin);
		if (found) publicUrls.add(found.origin);
		if (info?.publicUrl) publicUrls.add(info.publicUrl.replace(/\/+$/, ''));
		const checks = await runDoctor({
			dataDir: SERVER_ENV.DATA_DIR,
			port: getClopenPublicPort(),
			host: SERVER_ENV.HOST,
			running: true,
			inServer: true,
			publicUrls: [...publicUrls],
			tunnelRequested: tunnelRequested(),
			version: info?.version ?? '0.0.0'
		});
		return { checks };
	});
