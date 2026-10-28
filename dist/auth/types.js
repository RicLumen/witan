/**
 * Credential record types (S3 native auth foundation).
 *
 * Design (S3 consult verdict, Q2): one record per credential, stored as
 * its own file under the auth root; config, checkpoints and ledgers only
 * ever carry the opaque CredentialRef, never the value. `revision`
 * increments on every persisted state commit; `credentialVersion` is
 * caller-managed and changes only when the credential itself changes
 * (import, refresh, re-import) — the store never invents a new version
 * on its own, so a version change always means the secret changed.
 */
export {};
