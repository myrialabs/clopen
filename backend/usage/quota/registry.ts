/**
 * Which reader answers for which provider.
 *
 * Built from a scan of every provider Clopen's engines can use — OpenCode's
 * models.dev catalog, Cline's and Pi's built-in providers, Qwen's presets
 * (371 ids): each provider's API was probed for the usual quota / balance
 * routes (a 401 to an invalid key means the route exists), and its docs were
 * searched for documented ones. A provider is listed here only when a route
 * was confirmed; the rest get a reason in NO_QUOTA_API or the generic one.
 *
 * Keys are provider ids as the engines spell them; several engines spell the
 * same service differently (moonshot / moonshotai, kimi-coding /
 * kimi-code-plan-cn …), so each spelling is listed.
 */

import type { QuotaSourceId } from '$shared/types/usage';
import type { QuotaCredential } from './credentials';
import {
	readChatGpt,
	readClaude,
	readCloudflare,
	readCopilot,
	readDeepSeek,
	readKimi,
	readMiniMax,
	readMoonshot,
	readOllama,
	readOpenCodeGo,
	readOpenRouter,
	readZai,
	type SourceResult,
} from './sources';
import * as more from './balance-readers';

type ApiKeyCred = Extract<QuotaCredential, { kind: 'api_key' }>;

interface Reader {
	label: string;
	read(cred: QuotaCredential, provider: string): Promise<SourceResult>;
}

function apiKey(label: string, read: (cred: ApiKeyCred, provider: string) => Promise<SourceResult>): Reader {
	return {
		label,
		read: (cred, provider) => {
			if (cred.kind !== 'api_key') throw new Error(`${label} reads usage with an API key`);
			return read(cred, provider);
		},
	};
}

/** Routers that copy OpenRouter's /key and /credits. */
const OPENROUTER_COMPATIBLE: Record<string, [string, string]> = {
	infersia: ['Infersia', 'https://api.infersia.com/v1'],
	sparrowcodes: ['SparrowCodes', 'https://api.sparrowcodes.com/v1'],
	lowrouter: ['LowRouter', 'https://api.lowrouter.ai/v1'],
	abliteratedllm: ['AbliteratedLLM', 'https://api.abliteratedllm.dev/v1'],
	bumo: ['Bumo', 'https://router.bumo.ai/v1'],
	hubris: ['Hubris', 'https://api.hubris.pw/v1'],
	phase: ['Phase', 'https://router.phase.xyz/v1'],
};

/** one-api / new-api gateways keeping OpenAI's /dashboard/billing routes. */
const OPENAI_BILLING: Record<string, [string, string]> = {
	apiko: ['Apiko', 'https://api.apiko.app/v1'],
	uplinkswitch: ['UplinkSwitch', 'https://api.uplinkswitch.com/v1'],
	agnes: ['Agnes AI', 'https://apihub.agnes-ai.com/v1'],
	ruapi: ['RuAPI', 'https://www.ruapi.ai/v1'],
	agentrouter: ['AgentRouter', 'https://agentrouter.org/v1'],
	tokengo: ['TokenGo', 'https://api.tokengo.com/v1'],
	toapis: ['ToAPIs', 'https://toapis.com/v1'],
	xxapi: ['XXAPI', 'https://xxapi.ai/v1'],
	tokenrouter: ['TokenRouter', 'https://api.tokenrouter.com/v1'],
	adzuki: ['Adzuki', 'https://adzukiai.com/v1'],
	cheapaimodel: ['CheapAIModel', 'https://api.cheapaimodel.ai/v1'],
	'teapot-router': ['Teapot Router', 'https://api.teapotrouter.com/v1'],
	ezkielyna: ['Ezkielyna', 'https://api.ezkielyna.store/v1'],
	orcarouter: ['OrcaRouter', 'https://api.orcarouter.ai/v1'],
	vancine: ['Vancine', 'https://vancine.com/v1'],
	modelis: ['Modelis', 'https://modelishub.com/v1'],
	wallaby: ['Wallaby', 'https://api.wallabytoken.com/v1'],
	aihubmix: ['AIHubMix', 'https://api.aihubmix.com/v1'],
	steadyrouter: ['SteadyRouter', 'https://api.steadyrouter.com/v1'],
	inferris: ['Inferris', 'https://api.inferris.ai/v1'],
	inferx: ['InferX', 'https://model.inferx.net/v1'],
};

/** Balance routes read by the shared reader, which recognises the balance and spending limits in them. */
const GUESSED_BALANCE: Record<string, [string, string]> = {
	'hpc-ai': ['HPC-AI', 'https://api.hpc-ai.com/inference/v1/user/balance'],
	tenstorrent: ['Tenstorrent', 'https://console.tenstorrent.com/v1/billing/balance'],
	berget: ['Berget AI', 'https://api.berget.ai/v1/account'],
	wally: ['Wally', 'https://inference.runanywhere.ai/v1/credits'],
	logits: ['Logits', 'https://api.logits.com/v1/balance'],
	therouter: ['TheRouter', 'https://api.therouter.ai/v1/user/balance'],
	teamorouter: ['TeamoRouter', 'https://api.teamorouter.com/v1/billing/balance'],
	melious: ['Melious', 'https://api.melious.ai/v1/billing/balance'],
	tokenify: ['Tokenify', 'https://api.tokenify.dev/v1/credits'],
	moneo: ['Moneo', 'https://api.moneo.one/v1/balance'],
	blueclaw: ['BlueClaw', 'https://openai.blueclaw.network/api/v1/balance'],
	aigrow: ['AIGrow', 'https://aigrow.gg/v1/balance'],
	unrestricted: ['Unrestricted', 'https://api.unrestricted.sh/v1/account'],
	kunavo: ['Kunavo', 'https://api.kunavo.com/v1/balance'],
	neuralwatt: ['Neuralwatt', 'https://api.neuralwatt.com/v1/billing/balance'],
	impossibl: ['Impossibl', 'https://api.impossibl.com/v1/billing'],
	paraloncloud: ['ParalonCloud', 'https://paraloncloud.com/api/v1/balance'],
	aipg: ['AI Power Grid', 'https://api.aipowergrid.io/v1/account/credits'],
	runinfra: ['RunInfra', 'https://api.runinfra.ai/v1/credits'],
	'302ai': ['302.AI', 'https://api.302.ai/dashboard/balance'],
	aiand: ['ai&', 'https://api.aiand.com/billing/balance'],
};

const READERS: Record<string, Reader> = {
	// Subscriptions (signed in)
	claude: { label: 'Claude', read: cred => { if (cred.kind !== 'claude') throw new Error('Claude reads usage with a sign-in'); return readClaude(cred); } },
	chatgpt: { label: 'ChatGPT', read: cred => { if (cred.kind !== 'chatgpt') throw new Error('ChatGPT reads usage with a sign-in'); return readChatGpt(cred); } },
	'github-copilot': { label: 'GitHub Copilot', read: cred => { if (cred.kind !== 'github') throw new Error('Copilot reads usage with a GitHub token'); return readCopilot(cred); } },
	cline: apiKey('Cline', cred => more.readCline(cred.apiKey)),

	// API keys
	openrouter: apiKey('OpenRouter', cred => readOpenRouter(cred.apiKey)),
	'ollama-cloud': apiKey('Ollama Cloud', cred => readOllama(cred.apiKey)),
	deepseek: apiKey('DeepSeek', cred => readDeepSeek(cred.apiKey)),
	moonshot: apiKey('Moonshot AI', (cred, provider) => readMoonshot(cred.apiKey, cred.baseUrl, provider)),
	'kimi-coding': apiKey('Kimi Code', (cred, provider) => readKimi(cred.apiKey, provider === 'kimi-code-plan-global')),
	zai: apiKey('Z.ai', cred => readZai(cred.apiKey, false)),
	zhipu: apiKey('Zhipu AI', cred => readZai(cred.apiKey, true)),
	'zai-balance': apiKey('Z.ai', cred => more.readZhipuBalance(cred.apiKey, false)),
	'zhipu-balance': apiKey('Zhipu AI', cred => more.readZhipuBalance(cred.apiKey, true)),
	minimax: apiKey('MiniMax', cred => readMiniMax(cred.apiKey, false)),
	'minimax-cn': apiKey('MiniMax (China)', cred => readMiniMax(cred.apiKey, true)),
	'opencode-go': apiKey('OpenCode Go', cred => readOpenCodeGo(cred.apiKey)),
	cloudflare: apiKey('Cloudflare Workers AI', cred => readCloudflare(cred)),
	aimlapi: apiKey('AIMLAPI', cred => more.readAimlapi(cred.apiKey)),
	'nano-gpt': apiKey('NanoGPT', cred => more.readNanoGpt(cred.apiKey)),
	primalabs: apiKey('PrimaLabs', cred => more.readPrimaLabs(cred.apiKey)),
	venice: apiKey('Venice', cred => more.readVenice(cred.apiKey)),
	ofox: apiKey('OfoxAI', cred => more.readOfox(cred.apiKey)),
	kenari: apiKey('Kenari', cred => more.readKenari(cred.apiKey)),
	pareto: apiKey('Pareto', cred => more.readPareto(cred.apiKey)),
	powerspring: apiKey('Powerspring', cred => more.readPowerspring(cred.apiKey)),
	boundless: apiKey('Boundless', cred => more.readBoundless(cred.apiKey)),
	coralbricks: apiKey('CoralBricks', cred => more.readCoralBricks(cred.apiKey)),
	crossmodel: apiKey('CrossModel', cred => more.readCrossModel(cred.apiKey)),
	hyper: apiKey('Hyper', cred => more.readHyper(cred.apiKey)),
	llmgateway: apiKey('LLM Gateway', cred => more.readLlmGateway(cred.apiKey)),
	vercel: apiKey('Vercel AI Gateway', cred => more.readVercelGateway(cred.apiKey)),
	siliconflow: apiKey('SiliconFlow', cred => more.readSiliconFlow(cred.apiKey)),
	stepfun: apiKey('StepFun', cred => more.readStepFun(cred.apiKey, false)),
	'stepfun-ai': apiKey('StepFun', cred => more.readStepFun(cred.apiKey, true)),
	novita: apiKey('Novita AI', cred => more.readNovita(cred.apiKey)),
	mimo: apiKey('Xiaomi MiMo', cred => more.readMimo(cred.apiKey)),
	'mimo-token-plan-cn': apiKey('Xiaomi MiMo Token Plan', cred => more.readMimoTokenPlan(cred.apiKey, 'cn')),
	'mimo-token-plan-sgp': apiKey('Xiaomi MiMo Token Plan', cred => more.readMimoTokenPlan(cred.apiKey, 'sgp')),
	'mimo-token-plan-ams': apiKey('Xiaomi MiMo Token Plan', cred => more.readMimoTokenPlan(cred.apiKey, 'ams')),
	mistral: apiKey('Mistral', cred => more.readMistral(cred.apiKey)),
	synthetic: apiKey('Synthetic', cred => more.readSynthetic(cred.apiKey)),
	commandcode: apiKey('Command Code', cred => more.readCommandCode(cred.apiKey)),
};

for (const [id, [label, base]] of Object.entries(OPENROUTER_COMPATIBLE)) {
	READERS[`orc:${id}`] = apiKey(label, cred => more.readOpenRouterCompatible(cred.apiKey, base, label, id));
}
for (const [id, [label, base]] of Object.entries(OPENAI_BILLING)) {
	READERS[`billing:${id}`] = apiKey(label, cred => more.readOpenAiBilling(cred.apiKey, base, label, id));
}
for (const [id, [label, url]] of Object.entries(GUESSED_BALANCE)) {
	READERS[`balance:${id}`] = apiKey(label, cred => more.readGuessedBalance(cred.apiKey, url, label, id));
}

/** API-key providers → reader, by every id the engines use. */
const API_KEY_PROVIDERS: Record<string, QuotaSourceId> = {
	openrouter: 'openrouter',
	'ollama-cloud': 'ollama-cloud',
	deepseek: 'deepseek',
	moonshotai: 'moonshot', 'moonshotai-cn': 'moonshot', moonshot: 'moonshot',
	'kimi-for-coding': 'kimi-coding', 'kimi-coding': 'kimi-coding', 'kimi-code-plan-cn': 'kimi-coding', 'kimi-code-plan-global': 'kimi-coding',
	'zai-coding-plan': 'zai', 'zhipuai-coding-plan': 'zhipu', 'zai-coding-cn': 'zhipu',
	zai: 'zai-balance', zhipuai: 'zhipu-balance',
	minimax: 'minimax', 'minimax-coding-plan': 'minimax', 'minimax-cn': 'minimax-cn', 'minimax-cn-coding-plan': 'minimax-cn',
	'opencode-go': 'opencode-go',
	'cloudflare-workers-ai': 'cloudflare',
	aimlapi: 'aimlapi',
	'nano-gpt': 'nano-gpt',
	primalabs: 'primalabs',
	venice: 'venice',
	ofox: 'ofox',
	kenari: 'kenari',
	pareto: 'pareto',
	powerspring: 'powerspring',
	boundless: 'boundless',
	coralbricks: 'coralbricks',
	crossmodel: 'crossmodel',
	hyper: 'hyper',
	llmgateway: 'llmgateway', 'llmgateway-providers': 'llmgateway',
	vercel: 'vercel', 'vercel-ai-gateway': 'vercel',
	'siliconflow-cn': 'siliconflow',
	stepfun: 'stepfun', 'stepfun-step-plan': 'stepfun',
	'stepfun-ai': 'stepfun-ai', 'stepfun-ai-step-plan': 'stepfun-ai',
	'novita-ai': 'novita', novita: 'novita',
	xiaomi: 'mimo',
	'xiaomi-token-plan-cn': 'mimo-token-plan-cn', 'xiaomi-token-plan-sgp': 'mimo-token-plan-sgp', 'xiaomi-token-plan-ams': 'mimo-token-plan-ams',
	mistral: 'mistral',
	synthetic: 'synthetic',
	commandcode: 'commandcode',
	cline: 'cline', 'cline-pass': 'cline',
	...Object.fromEntries(Object.keys(OPENROUTER_COMPATIBLE).map(id => [id, `orc:${id}`])),
	...Object.fromEntries(Object.keys(OPENAI_BILLING).map(id => [id, `billing:${id}`])),
	...Object.fromEntries(Object.keys(GUESSED_BALANCE).map(id => [id, `balance:${id}`])),
};

/** Sign-ins (OAuth) → reader, by provider id. */
const OAUTH_PROVIDERS: Record<string, QuotaSourceId> = {
	anthropic: 'claude',
	'claude-code': 'claude',
	'openai-codex': 'chatgpt',
	'openai-chatgpt': 'chatgpt',
	'github-copilot': 'github-copilot',
	'kimi-coding': 'kimi-coding',
	openrouter: 'openrouter',
	cline: 'cline',
	'cline-pass': 'cline',
};

/** The reader for a provider, or 'none' when the provider has no route to read. */
export function quotaSourceFor(provider: string, auth: 'api_key' | 'oauth'): QuotaSourceId {
	return (auth === 'oauth' ? OAUTH_PROVIDERS[provider] : API_KEY_PROVIDERS[provider]) ?? 'none';
}

export function sourceLabel(source: QuotaSourceId): string {
	return READERS[source]?.label ?? (source === 'none' ? 'No quota API' : source);
}

export async function readQuotaSource(source: QuotaSourceId, cred: QuotaCredential, provider: string): Promise<SourceResult> {
	const reader = READERS[source];
	if (!reader) throw new Error(`No usage reader for ${source}`);
	return reader.read(cred, provider);
}

const ALIBABA = 'Alibaba Model Studio has no API that reports a balance or plan quota for an API key. Check the Alibaba Cloud console.';
const LOCAL = 'Runs on your own machine: there is nothing to run out of.';
const MANAGEMENT_KEY = 'reports its balance only to a management key, not to the API key used for chats.';

/**
 * Why a provider shows no limits, checked provider by provider. Each says
 * what the provider does offer, so "nothing here" is never a guess.
 */
export const NO_QUOTA_API: Record<string, string> = {
	groq: 'Groq sets limits per model, per minute and per day, and only reports them on each request. There is no API to read them for the account.',
	nvidia: 'NVIDIA has no API that reports remaining credits. Check build.nvidia.com.',
	alibaba: ALIBABA, 'alibaba-cn': ALIBABA, 'dashscope-intl': ALIBABA, 'dashscope-cn': ALIBABA,
	'alibaba-coding-plan': ALIBABA, 'alibaba-coding-plan-cn': ALIBABA, 'alibaba-token-plan': ALIBABA, 'alibaba-token-plan-cn': ALIBABA,
	qwen: ALIBABA, 'qwen-code': ALIBABA, 'qwen-token-plan': ALIBABA, 'qwen-token-plan-cn': ALIBABA, 'qwen-token-plan-individual': ALIBABA,
	anthropic: 'An Anthropic API key cannot read its organization\'s balance. Check console.anthropic.com.',
	openai: 'An OpenAI API key cannot read its organization\'s balance. Check platform.openai.com.',
	'openai-native': 'An OpenAI API key cannot read its organization\'s balance. Check platform.openai.com.',
	google: 'Gemini API keys have no API that reports remaining quota. Check Google AI Studio.',
	gemini: 'Gemini API keys have no API that reports remaining quota. Check Google AI Studio.',
	'google-vertex': 'Vertex AI quotas live in Google Cloud and need cloud credentials to read.',
	vertex: 'Vertex AI quotas live in Google Cloud and need cloud credentials to read.',
	'amazon-bedrock': 'Bedrock quotas live in AWS Service Quotas and need AWS credentials to read.',
	bedrock: 'Bedrock quotas live in AWS Service Quotas and need AWS credentials to read.',
	azure: 'Azure OpenAI quotas live in the Azure portal and need Azure credentials to read.',
	volcengine: 'Volcengine reads usage only with the account AccessKey and Secret, not the inference API key.',
	'volcengine-coding-plan': 'Volcengine reads usage only with the account AccessKey and Secret, not the inference API key.',
	doubao: 'Volcengine reads usage only with the account AccessKey and Secret, not the inference API key.',
	siliconflow: 'SiliconFlow retired the balance API on its international site. Check cloud.siliconflow.com.',
	opencode: 'OpenCode Zen is pay as you go with no usage API. Check opencode.ai.',
	edenai: `Eden AI ${MANAGEMENT_KEY}`,
	tokenlab: `TokenLab ${MANAGEMENT_KEY}`,
	fireworks: 'Fireworks reads quotas with an account id and an admin key, not the inference API key.',
	'fireworks-ai': 'Fireworks reads quotas with an account id and an admin key, not the inference API key.',
	together: 'Together AI has no API that reports a credit balance. Check api.together.ai.',
	togetherai: 'Together AI has no API that reports a credit balance. Check api.together.ai.',
	xai: 'xAI has no API that reports a balance for an API key. Check console.x.ai.',
	cohere: 'Cohere has no API that reports a balance for an API key.',
	perplexity: 'Perplexity has no API that reports remaining credits for an API key.',
	cerebras: 'Cerebras has no API that reports remaining quota for an API key.',
	sambanova: 'SambaNova has no API that reports remaining quota for an API key.',
	huggingface: 'Hugging Face reports billing only per organization, with an admin token.',
	deepinfra: 'DeepInfra has no API that reports a balance for an API key.',
	requesty: 'Requesty has no API that reports a balance for an API key.',
	nebius: 'Nebius Token Factory has no API that reports a balance for an API key.',
	'grok-build': 'Grok Build has no API that reports a plan\'s remaining usage for an API key. Check grok.com/dashboard/usage.',
	vikey: 'Vikey has no API that reports a balance. Check the Vikey dashboard.',
	'vikey-token-plan': 'Vikey has no documented API that reports a plan\'s 5-hour and weekly limits. Check the Token Plan menu in the Vikey dashboard.',
	ollama: LOCAL, lmstudio: LOCAL, litellm: LOCAL, 'atomic-chat': LOCAL, lynkr: LOCAL, 'privatemode-ai': LOCAL,
};
