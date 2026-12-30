import { DEFAULT_MODEL_CONTEXT, DEFAULT_MODEL_OUTPUT } from '$shared/constants/model-limits';

/** One model of a custom provider, as edited in its form. */
export interface ProviderModelRow {
	code: string;
	alias: string;
	hidden: boolean;
	/** Null while the field is empty, which means the default. */
	context: number | null;
	output: number | null;
}

/** What a provider's `options` column says about its models. */
interface ProviderModelOptions {
	models?: string[];
	modelNames?: Record<string, string>;
	hiddenModels?: string[];
	modelLimits?: Record<string, { context?: number; output?: number }>;
	/** Limits for the whole provider, from before each model had its own. */
	contextLimit?: number;
	outputLimit?: number;
}

export function newModelRow(code = '', context?: number): ProviderModelRow {
	return { code, alias: '', hidden: false, context: context ?? DEFAULT_MODEL_CONTEXT, output: DEFAULT_MODEL_OUTPUT };
}

export function rowsFromOptions(options: string): ProviderModelRow[] {
	const opts = JSON.parse(options || '{}') as ProviderModelOptions;
	const hidden = new Set(opts.hiddenModels ?? []);
	return (opts.models ?? []).map(code => ({
		code,
		alias: opts.modelNames?.[code] ?? '',
		hidden: hidden.has(code),
		context: opts.modelLimits?.[code]?.context ?? opts.contextLimit ?? DEFAULT_MODEL_CONTEXT,
		output: opts.modelLimits?.[code]?.output ?? opts.outputLimit ?? DEFAULT_MODEL_OUTPUT
	}));
}

export function rowsToOptions(rows: ProviderModelRow[]): string {
	const models: string[] = [];
	const modelNames: Record<string, string> = {};
	const hiddenModels: string[] = [];
	const modelLimits: Record<string, { context: number; output: number }> = {};
	for (const row of rows) {
		const code = row.code.trim();
		if (!code) continue;
		models.push(code);
		const alias = row.alias.trim();
		if (alias) modelNames[code] = alias;
		if (row.hidden) hiddenModels.push(code);
		modelLimits[code] = { context: row.context || DEFAULT_MODEL_CONTEXT, output: row.output || DEFAULT_MODEL_OUTPUT };
	}
	return JSON.stringify({
		models,
		modelNames: Object.keys(modelNames).length > 0 ? modelNames : undefined,
		hiddenModels: hiddenModels.length > 0 ? hiddenModels : undefined,
		modelLimits: models.length > 0 ? modelLimits : undefined
	});
}

/**
 * Add the models a server listed to the ones already in the form.
 *
 * Nothing the user filled in is lost: rows keep their order, alias, visibility
 * and limits, and a model the server does not list stays. Only a context still
 * at the default gives way to the one the server reports.
 */
export function mergeFetchedModels(rows: ProviderModelRow[], fetched: { id: string; context?: number }[]): ProviderModelRow[] {
	const listed = new Map(fetched.map(m => [m.id, m]));
	const kept = rows.filter(row => row.code.trim()).map(row => {
		const context = listed.get(row.code.trim())?.context;
		const untouched = !row.context || row.context === DEFAULT_MODEL_CONTEXT;
		return context && untouched ? { ...row, context } : row;
	});
	const present = new Set(kept.map(row => row.code.trim()));
	return [...kept, ...[...listed.values()].filter(m => !present.has(m.id)).map(m => newModelRow(m.id, m.context))];
}
