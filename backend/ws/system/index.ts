/**
 * System Router
 *
 * Combines all system WebSocket handlers into a single router.
 *
 * Structure:
 * - operations.ts: HTTP endpoints for system operations (clear-data)
 */

import { createRouter } from '$shared/utils/ws-server';
import { t } from 'elysia';
import { operationsHandler, updateRunSchema } from './operations';
import { deviceInfoHandler } from './device-info';
import { doctorHandler } from './doctor';

export const systemRouter = createRouter()
	.merge(operationsHandler)
	.merge(deviceInfoHandler)
	.merge(doctorHandler)
	// Declare system:update-completed event (broadcast after successful package update)
	.emit('system:update-completed', t.Object({
		fromVersion: t.String(),
		toVersion: t.String()
	}))
	// Declare system:restarting event (broadcast just before a restart from the UI)
	.emit('system:restarting', t.Object({
		toVersion: t.String()
	}))
	// The update in progress changed (backend/update/run.ts): every tab shows the same run
	.emit('system:update-run', updateRunSchema);
