/**
 * SSH Keys — the shared key store (Settings → Git → SSH Keys).
 *
 * A key is generated or imported once and then used by git accounts, SSH
 * hosts and the Clopen agent. The private half and its passphrase never cross
 * to a client; the DTO carries only whether a passphrase is set.
 */

export type SshKeyType = 'ed25519' | 'rsa' | 'ecdsa';

export type SshKeySource = 'generated' | 'imported';

/** Something that uses a key — shown as "Used by" and checked before a delete. */
export interface SshKeyUsage {
	kind: 'git-auth' | 'git-signing' | 'ssh-host';
	id: string;
	label: string;
}

export interface SshKeyDTO {
	id: string;
	label: string;
	/** Wire type, e.g. `ssh-ed25519`. `unknown` when no public key could be read. */
	keyType: string;
	/** Readable type, e.g. `ED25519`, `RSA 4096`. */
	typeLabel: string;
	/** Full `type base64 comment` line, ready to paste into a host. */
	publicKey: string;
	comment: string;
	fingerprintSha256: string;
	fingerprintMd5: string;
	source: SshKeySource;
	hasPassphrase: boolean;
	/** Offered to `ssh` and `git` in Clopen terminals through the Clopen agent. */
	agentEnabled: boolean;
	/** Where the key was exported in `~/.ssh`, when it was. */
	exportedPath: string | null;
	/** Private key file Clopen keeps for `ssh -i` and commit signing. */
	keyPath: string;
	usedBy: SshKeyUsage[];
	createdAt: string;
	updatedAt: string;
	lastUsedAt: string | null;
}

/** A key found in the machine's `~/.ssh`. Shown read-only, importable. */
export interface MachineSshKey {
	/** Path of the `.pub` file. */
	publicKeyPath: string;
	/** Path of the private key next to it, when one exists. */
	privateKeyPath: string | null;
	keyType: string;
	typeLabel: string;
	publicKey: string;
	comment: string;
	fingerprintSha256: string;
	fingerprintMd5: string;
	/** Id of the stored key with the same public key, when already imported. */
	importedAs: string | null;
}

export interface SshKeyGenerateInput {
	label: string;
	type: SshKeyType;
	/** RSA only: 3072 or 4096. */
	bits?: number;
	comment?: string;
}

export interface SshKeyImportInput {
	label: string;
	privateKey: string;
	passphrase?: string;
}

export interface SshKeyUpdateInput {
	label?: string;
	agentEnabled?: boolean;
}

/** A hosting account a key can be added to in one click. */
export interface SshKeyHostAccount {
	accountId: string;
	provider: 'github' | 'gitlab';
	label: string;
	host: string;
	/** Where the key is already registered on this account, as far as it could be read. */
	registeredAs: { auth: boolean; signing: boolean } | null;
	/** Why `registeredAs` could not be read — usually a missing permission. */
	statusError: string | null;
}

export type SshKeyHostUsage = 'auth' | 'signing';

/** State of the Clopen agent, shown at the top of SSH Keys. */
export interface SshAgentStatus {
	running: boolean;
	socketPath: string | null;
	/** The agent Clopen forwards to for keys it does not hold, when there is one. */
	upstreamSocket: string | null;
	error: string | null;
}
