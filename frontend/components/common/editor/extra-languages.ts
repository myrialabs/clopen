/**
 * Languages Monaco does not ship, for files `monaco-languages.ts` names.
 *
 * A language id Monaco has never heard of falls back to plain text: no colour,
 * and — less visibly — no comment syntax, so Toggle Line Comment (Ctrl/Cmd+/)
 * silently does nothing. Every language here therefore declares its comments
 * first; the grammar after it only needs to be good enough to read by.
 */
import type * as Monaco from 'monaco-editor';

type LanguageConfiguration = Monaco.languages.LanguageConfiguration;
type MonarchLanguage = Monaco.languages.IMonarchLanguage;

const QUOTES = [
	{ open: '"', close: '"', notIn: ['string', 'comment'] },
	{ open: "'", close: "'", notIn: ['string', 'comment'] }
];

const BRACKETS: LanguageConfiguration['brackets'] = [
	['{', '}'],
	['[', ']'],
	['(', ')']
];

const BRACKET_PAIRS = BRACKETS.map(([open, close]) => ({ open, close }));

const STRINGS: MonarchLanguage['tokenizer'][string] = [
	[/"([^"\\]|\\.)*"/, 'string'],
	[/'([^'\\]|\\.)*'/, 'string']
];

const NUMBERS: MonarchLanguage['tokenizer'][string] = [[/\b\d+(\.\d+)?\b/, 'number']];

interface ExtraLanguage {
	id: string;
	/** The name a language menu shows. */
	alias: string;
	configuration: LanguageConfiguration;
	tokens: MonarchLanguage;
}

const EXTRA_LANGUAGES: ExtraLanguage[] = [
	{
		id: 'env',
		alias: 'Dotenv',
		configuration: {
			comments: { lineComment: '#' },
			brackets: [['{', '}']],
			autoClosingPairs: [...QUOTES, { open: '{', close: '}' }],
			surroundingPairs: [...QUOTES, { open: '{', close: '}' }]
		},
		tokens: {
			tokenizer: {
				root: [
					[/^\s*#.*$/, 'comment'],
					[/^(\s*(?:export\s+)?)([\w.[\]-]+)(\s*=)/, ['keyword', 'key', 'delimiter']],
					[/\s#.*$/, 'comment'],
					...STRINGS,
					[/\$\{[^}]*\}|\$\w+/, 'variable']
				]
			}
		}
	},
	{
		id: 'toml',
		alias: 'TOML',
		configuration: {
			comments: { lineComment: '#' },
			brackets: BRACKETS,
			autoClosingPairs: [...BRACKET_PAIRS, ...QUOTES],
			surroundingPairs: [...BRACKET_PAIRS, ...QUOTES]
		},
		tokens: {
			tokenizer: {
				root: [
					[/#.*$/, 'comment'],
					[/^\s*\[\[?[^\]]*\]\]?/, 'type'],
					[/^(\s*)([\w.\-"']+)(\s*=)/, ['', 'key', 'delimiter']],
					[/"""/, 'string', '@multiline'],
					...STRINGS,
					[/\b(true|false)\b/, 'keyword'],
					...NUMBERS
				],
				multiline: [
					[/"""/, 'string', '@pop'],
					[/./, 'string']
				]
			}
		}
	},
	{
		id: 'ignore',
		alias: 'Ignore',
		configuration: { comments: { lineComment: '#' } },
		tokens: {
			tokenizer: {
				root: [
					[/^\s*#.*$/, 'comment'],
					[/^!/, 'keyword']
				]
			}
		}
	},
	{
		id: 'makefile',
		alias: 'Makefile',
		configuration: {
			comments: { lineComment: '#' },
			brackets: BRACKETS,
			autoClosingPairs: [...BRACKET_PAIRS, ...QUOTES]
		},
		tokens: {
			tokenizer: {
				root: [
					[/#.*$/, 'comment'],
					[/^[\w.%/-]+(?=\s*::?(?!=))/, 'type'],
					[/^\s*(ifeq|ifneq|ifdef|ifndef|else|endif|include|-include|define|endef|export)\b/, 'keyword'],
					[/\$[({][^)}]*[)}]|\$[@<^?*%]/, 'variable'],
					...STRINGS
				]
			}
		}
	},
	{
		id: 'haskell',
		alias: 'Haskell',
		configuration: {
			comments: { lineComment: '--', blockComment: ['{-', '-}'] },
			brackets: BRACKETS,
			autoClosingPairs: [...BRACKET_PAIRS, { open: '"', close: '"', notIn: ['string', 'comment'] }]
		},
		tokens: {
			tokenizer: {
				root: [
					[/--.*$/, 'comment'],
					[/\{-/, 'comment', '@block'],
					[/\b(module|import|where|let|in|case|of|if|then|else|data|type|newtype|class|instance|deriving|do|qualified|as)\b/, 'keyword'],
					[/\b[A-Z][\w']*/, 'type'],
					[/"([^"\\]|\\.)*"/, 'string'],
					...NUMBERS
				],
				block: [
					[/-\}/, 'comment', '@pop'],
					[/./, 'comment']
				]
			}
		}
	},
	{
		id: 'erlang',
		alias: 'Erlang',
		configuration: {
			comments: { lineComment: '%' },
			brackets: BRACKETS,
			autoClosingPairs: [...BRACKET_PAIRS, ...QUOTES]
		},
		tokens: {
			tokenizer: {
				root: [
					[/%.*$/, 'comment'],
					[/\b(module|export|import|fun|case|of|end|if|receive|after|when|try|catch|begin|spawn)\b/, 'keyword'],
					[/-\w+/, 'keyword'],
					[/\b[A-Z_]\w*/, 'variable'],
					...STRINGS,
					...NUMBERS
				]
			}
		}
	},
	{
		id: 'matlab',
		alias: 'MATLAB',
		configuration: {
			comments: { lineComment: '%', blockComment: ['%{', '%}'] },
			brackets: BRACKETS,
			autoClosingPairs: [...BRACKET_PAIRS, ...QUOTES]
		},
		tokens: {
			tokenizer: {
				root: [
					[/%.*$/, 'comment'],
					[/\b(function|end|if|elseif|else|for|while|switch|case|otherwise|return|break|continue|try|catch)\b/, 'keyword'],
					...STRINGS,
					...NUMBERS
				]
			}
		}
	}
];

export function registerExtraLanguages(monaco: typeof Monaco): void {
	for (const language of EXTRA_LANGUAGES) {
		monaco.languages.register({ id: language.id, aliases: [language.alias] });
		monaco.languages.setLanguageConfiguration(language.id, language.configuration);
		monaco.languages.setMonarchTokensProvider(language.id, language.tokens);
	}
}
