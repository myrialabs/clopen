const LANGUAGE_BY_EXTENSION: Record<string, string> = {
	js: 'javascript',
	jsx: 'javascript',
	ts: 'typescript',
	tsx: 'typescript',
	mjs: 'javascript',
	cjs: 'javascript',

	html: 'html',
	htm: 'html',
	css: 'css',
	scss: 'scss',
	// Monaco has no indented-Sass grammar; SCSS is the closest it can draw.
	sass: 'scss',
	less: 'less',

	py: 'python',
	pyx: 'python',
	pyi: 'python',

	java: 'java',
	class: 'java',

	c: 'c',
	cpp: 'cpp',
	cxx: 'cpp',
	cc: 'cpp',
	h: 'c',
	hpp: 'cpp',
	hxx: 'cpp',

	cs: 'csharp',
	csx: 'csharp',

	go: 'go',
	rs: 'rust',

	php: 'php',
	phtml: 'php',

	rb: 'ruby',
	rbw: 'ruby',

	swift: 'swift',
	kt: 'kotlin',
	kts: 'kotlin',
	scala: 'scala',
	sc: 'scala',
	r: 'r',
	m: 'matlab',

	sh: 'shell',
	bash: 'shell',
	zsh: 'shell',
	fish: 'shell',

	ps1: 'powershell',
	psm1: 'powershell',
	bat: 'bat',
	cmd: 'bat',

	sql: 'sql',
	xml: 'xml',
	xsd: 'xml',
	xsl: 'xml',
	svg: 'xml',

	json: 'json',
	jsonc: 'json',

	yaml: 'yaml',
	yml: 'yaml',
	toml: 'toml',
	ini: 'ini',
	cfg: 'ini',
	conf: 'ini',

	md: 'markdown',
	markdown: 'markdown',

	dockerfile: 'dockerfile',
	mk: 'makefile',

	lua: 'lua',
	pl: 'perl',
	pm: 'perl',
	hs: 'haskell',
	fs: 'fsharp',
	fsx: 'fsharp',
	clj: 'clojure',
	cljs: 'clojure',
	erl: 'erlang',
	ex: 'elixir',
	exs: 'elixir',
	dart: 'dart',
	sol: 'solidity',
	graphql: 'graphql',
	gql: 'graphql',

	svelte: 'html',
	vue: 'html',

	env: 'env',
	txt: 'plaintext',
	log: 'plaintext',
};

/**
 * Files known by their whole name rather than an extension — mostly dotfiles,
 * where "the extension" is the name itself. Matched lowercase.
 */
const LANGUAGE_BY_FILENAME: Record<string, string> = {
	dockerfile: 'dockerfile',
	containerfile: 'dockerfile',
	makefile: 'makefile',
	gnumakefile: 'makefile',
	gemfile: 'ruby',
	rakefile: 'ruby',

	'.bashrc': 'shell',
	'.bash_profile': 'shell',
	'.bash_aliases': 'shell',
	'.zshrc': 'shell',
	'.zprofile': 'shell',
	'.zshenv': 'shell',
	'.profile': 'shell',
	'.envrc': 'shell',

	// Cloudflare Wrangler's local secrets, in dotenv format.
	'.dev.vars': 'env',

	'.gitignore': 'ignore',
	'.gitattributes': 'ignore',
	'.dockerignore': 'ignore',
	'.npmignore': 'ignore',
	'.prettierignore': 'ignore',
	'.eslintignore': 'ignore',
	'.vscodeignore': 'ignore',

	'.gitconfig': 'ini',
	'.gitmodules': 'ini',
	'.editorconfig': 'ini',
	'.npmrc': 'ini',

	'.babelrc': 'json',
	'.prettierrc': 'json',
	'.eslintrc': 'json',
	'.swcrc': 'json',
};

const DEFAULT_LANGUAGE = 'plaintext';

function baseName(filename: string): string {
	return filename.split(/[\\/]/).pop() ?? filename;
}

export function getLanguageFromExtension(ext: string): string {
	return LANGUAGE_BY_EXTENSION[ext.toLowerCase()] || DEFAULT_LANGUAGE;
}

/**
 * A dotenv file: `.env`, `.env.local`, `.env.production.local`, `prod.env`.
 * A name that ends in a real language's extension (`.env.json`, `app.env.ts`)
 * is that language instead.
 */
export function isEnvFileName(filename: string): boolean {
	const name = baseName(filename).toLowerCase();
	if (!/\.env(\.[\w-]+)*$/.test(name)) return false;
	if (name.endsWith('.env')) return true;
	const ext = name.split('.').pop() ?? '';
	return !(ext in LANGUAGE_BY_EXTENSION);
}

export function detectLanguageFromFilename(filename: string, fallback = DEFAULT_LANGUAGE): string {
	if (!filename) return fallback;
	const name = baseName(filename).toLowerCase();
	if (isEnvFileName(name)) return 'env';
	const byName = LANGUAGE_BY_FILENAME[name];
	if (byName) return byName;
	if (name.startsWith('dockerfile.') || name.endsWith('.dockerfile')) return 'dockerfile';
	return getLanguageFromExtension(name.split('.').pop() ?? '');
}

/** Languages Monaco ships a document formatter for. */
const FORMATTABLE_LANGUAGES = new Set(['typescript', 'javascript', 'json', 'css', 'scss', 'less', 'html']);

/**
 * Whether Format Document can be offered. A Svelte or Vue file opens as HTML
 * for its colours, but the HTML formatter does not know `{#if}` or `v-if`
 * and would rewrite them, so those are left alone.
 */
export function canFormatDocument(filename: string, language: string): boolean {
	if (/\.(svelte|vue)$/i.test(filename)) return false;
	return FORMATTABLE_LANGUAGES.has(language);
}
