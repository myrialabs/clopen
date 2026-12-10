/**
 * Unified Message Type System
 *
 * Engine-agnostic, strongly-typed message types for the Clopen chat system.
 *
 *   Engine SDK (Claude/OpenCode/Copilot)
 *          ↓ adapter converts
 *   EngineOutput (stream.ts)
 *          ↓ stream-manager routes
 *   UnifiedMessage (message.ts)  →  DB  →  Frontend
 */

// ── Common ───────────────────────────────────────────────────
export type {
	TokenUsage,
	StopReason,
	EngineType,
} from './common';

// ── Engine ──────────────────────────────────────────────────
export type {
	EngineModel,
	EngineInfo,
	ReasoningOption,
	ReasoningControl,
	QwenProviderPresetId,
	QwenProviderPreset,
	PiAuthMode,
	PiCredentialField,
	PiProviderPreset,
	ClineAuthMode,
	ClineCredentialField,
	ClineProviderPreset,
} from './engine';

// ── Tools ────────────────────────────────────────────────────
export type {
	BashInput,
	ReadInput,
	EditInput,
	WriteInput,
	GlobInput,
	GrepInput,
	WebFetchInput,
	WebSearchInput,
	AskUserQuestionInput,
	AskUserQuestion,
	AskUserQuestionOption,
	TodoWriteInput,
	TodoItem,
	TaskStatus,
	TaskCreateInput,
	TaskGetInput,
	TaskUpdateInput,
	TaskListInput,
	AgentInput,
	WorkflowInput,
	ReplInput,
	SendMessageInput,
	ListAgentsInput,
	ReadAgentInput,
	SendInboxInput,
	ContextBoardInput,
	TaskOutputInput,
	TaskStopInput,
	NotebookEditInput,
	ListMcpResourcesInput,
	ReadMcpResourceInput,
	ConfigInput,
	EnterWorktreeInput,
	ExitWorktreeInput,
	EnterPlanModeInput,
	ExitPlanModeInput,
	ExitPlanModePrompt,
	SkillInput,
	ToolSearchInput,
	ScheduleWakeupInput,
	MonitorInput,
	PushNotificationInput,
	RemoteTriggerInput,
	CronCreateInput,
	CronDeleteInput,
	CronListInput,
	PatchInput,
	ListInput,
	LspInput,
	ToolInputMap,
	KnownToolName,
	McpToolName,
	UnknownToolName,
} from './tool';

export {
	CANONICAL_TOOL_NAMES,
	toCanonicalToolName,
} from './tool';

export { toMcpServerStatus } from './stream';

export type {
	SubAgentToolActivity,
	SubAgentTextActivity,
	SubAgentReasoningActivity,
	SubAgentActivity,
	ToolResult,
	McpToolUseBlock,
	UnknownToolUseBlock,
	ToolUseBlock,
} from './tool';

// ── Messages ─────────────────────────────────────────────────
export type {
	MessageBase,
	MessageEngine,
	MessageModel,
	MessageParent,
	MessageAccount,
	TextBlock,
	ImageBlock,
	DocumentBlock,
	FileBlock,
	UserContentBlock,
	AssistantContentBlock,
	UserMessage,
	AssistantMessage,
	ReasoningMessage,
	CompactBoundaryMessage,
	UnifiedMessage,
} from './message';

// ── Display ──────────────────────────────────────────────────
export type {
	ToolGroup,
	BackgroundBashData,
} from './display';

// ── Stream & Engine ──────────────────────────────────────────
export type {
	TextDeltaEvent,
	StreamLifecycleEvent,
	StreamEvent,
	SuccessResultEvent,
	TurnBilling,
	ErrorResultEvent,
	ResultEvent,
	SystemInitEvent,
	McpServerStatus,
	RateLimitEvent,
	RateLimitType,
	NotificationEvent,
	BackgroundWorkEvent,
	BackgroundTask,
	BackgroundTaskKind,
	BackgroundTaskOrigin,
	BackgroundTaskEndStatus,
	TrackedBackgroundTask,
	BackgroundTaskOutput,
	EngineRetryStatus,
	EngineSilentStatus,
	EngineActivityStatus,
	EngineStatusEvent,
	PromptAcceptedEvent,
	EngineOutput,
	StreamEventType,
	StreamStatus,
	StreamNotification,
	PartialMessageData,
	MessageTransportData,
	StreamRequest,
} from './stream';
