import { describe, expect, test } from 'bun:test';
import type { SessionEvent } from '@microsoft/copilot-sdk';
import type { AssistantMessage, ToolUseBlock } from '$shared/types/unified';
import {
	captureUsage,
	convertAssistantMessage,
	convertCompactionComplete,
	convertQuotaObservation,
	convertSubagentEnded,
	convertSubagentStarted,
	createStreamConverterState,
	noteAutoModeResolved,
	noteCompactionStart,
	resolveParentToolUseId,
} from './message-converter';

type EventData<T extends SessionEvent['type']> = Extract<SessionEvent, { type: T }>['data'];

function quota(overrides: Partial<EventData<'session.quota_observation'>['observation']>): EventData<'session.quota_observation'> {
	return {
		observation: {
			accessState: 'allowed',
			capacityState: 'available',
			provider: { id: 'github', kind: 'capi', label: 'GitHub Copilot' },
			quotaId: 'premium_interactions',
			unit: 'requests',
			...overrides,
		},
	} as EventData<'session.quota_observation'>;
}

function budget(remainingPercentage: number, resetAtEpochMs?: number) {
	return {
		consumed: 0,
		entitlement: 300,
		overage: 0,
		overageAllowedWhenExhausted: false,
		remainingPercentage,
		unlimited: false,
		usageAllowedWhenExhausted: false,
		...(resetAtEpochMs && { resetAtEpochMs }),
	};
}

describe('convertQuotaObservation', () => {
	test('a healthy reading reports nothing', () => {
		const state = createStreamConverterState('s1', 'auto');
		expect(convertQuotaObservation(quota({ budgetMetadata: budget(80) }), state)).toBeNull();
		expect(convertQuotaObservation(quota({}), state)).toBeNull();
	});

	test('a budget running low is a warning with its reset in seconds', () => {
		const state = createStreamConverterState('s1', 'auto');
		expect(convertQuotaObservation(quota({ budgetMetadata: budget(5, 1_800_000_000_500) }), state)).toEqual({
			type: 'rate_limit',
			sessionId: 's1',
			status: 'allowed_warning',
			utilization: 0.95,
			resetsAt: 1_800_000_000,
			rateLimitType: null,
		});
	});

	test('an exhausted or denied account is a refusal', () => {
		const state = createStreamConverterState('s1', 'auto');
		expect(convertQuotaObservation(quota({ capacityState: 'exhausted' }), state)?.status).toBe('rejected');
		expect(convertQuotaObservation(quota({ accessState: 'denied' }), state)?.status).toBe('rejected');
	});

	test('an unlimited budget never warns', () => {
		const state = createStreamConverterState('s1', 'auto');
		expect(convertQuotaObservation(quota({ budgetMetadata: { ...budget(0), unlimited: true } }), state)).toBeNull();
	});
});

describe('convertCompactionComplete', () => {
	test('an applied compaction writes the boundary, then its summary', () => {
		const state = createStreamConverterState('s1', 'auto');
		noteCompactionStart({ compactionAttemptId: 'c1', trigger: 'manual' } as EventData<'session.compaction_start'>, state);
		const out = convertCompactionComplete({
			compactionAttemptId: 'c1',
			success: true,
			preCompactionTokens: 120_000,
			summaryContent: 'We fixed the login bug.',
		} as EventData<'session.compaction_complete'>, state);

		expect(out).toHaveLength(2);
		expect(out[0]).toMatchObject({ type: 'compact_boundary', sessionId: 's1', trigger: 'manual', preTokens: 120_000 });
		expect(out[1]).toMatchObject({ type: 'user', synthetic: true, content: [{ type: 'text', text: 'We fixed the login bug.' }] });
		expect(state.compactionTriggers.size).toBe(0);
	});

	test('an automatic compaction without a summary writes the boundary only', () => {
		const state = createStreamConverterState('s1', 'auto');
		noteCompactionStart({ compactionAttemptId: 'c1', trigger: 'threshold' } as EventData<'session.compaction_start'>, state);
		const out = convertCompactionComplete({ compactionAttemptId: 'c1', success: true } as EventData<'session.compaction_complete'>, state);
		expect(out).toHaveLength(1);
		expect(out[0]).toMatchObject({ type: 'compact_boundary', trigger: 'auto', preTokens: 0 });
	});

	test('a failed compaction changed nothing, so writes nothing', () => {
		const state = createStreamConverterState('s1', 'auto');
		noteCompactionStart({ compactionAttemptId: 'c1', trigger: 'threshold' } as EventData<'session.compaction_start'>, state);
		expect(convertCompactionComplete({ compactionAttemptId: 'c1', success: false } as EventData<'session.compaction_complete'>, state)).toEqual([]);
		expect(state.compactionTriggers.size).toBe(0);
	});
});

describe('resolveParentToolUseId', () => {
	test('a sub-agent event resolves through its agentId, even after the sub-agent ended', () => {
		const state = createStreamConverterState('s1', 'auto');
		const started = { agentId: 'agent-1', data: { toolCallId: 'task-1' } } as Parameters<typeof convertSubagentStarted>[0];
		convertSubagentStarted(started, state);
		convertSubagentEnded({ agentId: 'agent-1', data: {} } as Parameters<typeof convertSubagentEnded>[0], state);

		// SDK v2 no longer copies parentToolCallId onto usage and tool events.
		const lateUsage = { type: 'assistant.usage', agentId: 'agent-1', data: {} } as unknown as SessionEvent;
		expect(resolveParentToolUseId(lateUsage, state)).toBe('task-1');
	});

	test('a root agent event has no parent', () => {
		const state = createStreamConverterState('s1', 'auto');
		expect(resolveParentToolUseId({ type: 'assistant.usage', data: {} } as unknown as SessionEvent, state)).toBeNull();
	});
});

const PATCH = '*** Begin Patch\n*** Update File: kalkulator/index.html\n@@\n-  --bg: #071a12;\n+  --bg: #171307;\n*** End Patch\n';

function replyWith(toolRequest: Record<string, unknown>, state = createStreamConverterState('s1', 'auto')) {
	convertAssistantMessage({ messageId: 'm1', content: '', toolRequests: [toolRequest] } as unknown as EventData<'assistant.message'>, state);
	const [message] = captureUsage({ model: 'gpt-6-luna', modelDisplayName: 'GPT-6 Luna', isAuto: true } as EventData<'assistant.usage'>, state) as AssistantMessage[];
	return { message: message!, state };
}

describe('apply_patch', () => {
	test('the freeform patch string becomes a Patch block named after its first file', () => {
		const { message } = replyWith({ toolCallId: 'c1', name: 'apply_patch', arguments: PATCH, type: 'custom' });
		const block = message.content[0] as ToolUseBlock;
		expect(block.name).toBe('Patch');
		expect(block.input).toEqual({ filePath: 'kalkulator/index.html', patch: PATCH });
	});

	test('an object-shaped patch is read too', () => {
		const { message } = replyWith({ toolCallId: 'c1', name: 'apply_patch', arguments: { input: PATCH } });
		expect((message.content[0] as ToolUseBlock).input).toEqual({ filePath: 'kalkulator/index.html', patch: PATCH });
	});
});

describe('routed model', () => {
	test('a reply under Auto names the model that answered', () => {
		const { message, state } = replyWith({ toolCallId: 'c1', name: 'bash', arguments: { command: 'ls' } });
		expect(message.engine.model.id).toBe('auto');
		expect(message.engine.routedModel).toEqual({ id: 'gpt-6-luna', name: 'GPT-6 Luna' });
		expect(state.routedModel).toEqual({ id: 'gpt-6-luna', name: 'GPT-6 Luna' });
	});

	test('auto_mode_resolved names the pick before the first call, keeping a known display name', () => {
		const state = createStreamConverterState('s1', 'auto');
		noteAutoModeResolved({ chosenModel: 'mai-code-2-flash' } as EventData<'session.auto_mode_resolved'>, state);
		expect(state.routedModel).toEqual({ id: 'mai-code-2-flash', name: 'mai-code-2-flash' });

		state.routedModel = { id: 'gpt-6-luna', name: 'GPT-6 Luna' };
		noteAutoModeResolved({ chosenModel: 'gpt-6-luna' } as EventData<'session.auto_mode_resolved'>, state);
		expect(state.routedModel).toEqual({ id: 'gpt-6-luna', name: 'GPT-6 Luna' });
	});

	test('a model the user picked themselves is not called routed', () => {
		const state = createStreamConverterState('s1', 'gpt-6-luna');
		convertAssistantMessage({ messageId: 'm1', content: 'hi' } as EventData<'assistant.message'>, state);
		const [message] = captureUsage({ model: 'gpt-6-luna', modelDisplayName: 'GPT-6 Luna' } as EventData<'assistant.usage'>, state) as AssistantMessage[];
		expect(message!.engine.routedModel).toBeUndefined();
	});
});
