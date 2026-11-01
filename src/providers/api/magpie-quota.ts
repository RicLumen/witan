/**
 * Magpie quota observation (UAA-L11).
 *
 * witan asks magpie's HTTP API and shows what that response contains.
 * It does not read magpie's config files, does not decide that a pool
 * is verified, and does not gate calls on the numbers.
 *
 * QuotaWindow in magpie (internal/provider/subscription_usage.go) reports
 * `used`, `resetsAt`, `unit`, `limit`, and `balance` (a leftover the
 * vendor stated). It has no `remaining` field. This module does not
 * invent one, and it does not copy fields outside that set.
 *
 * The request is `GET /v1/magpie/quotas?kept=1`: the same route, the
 * snapshot magpie already holds, so status does not wait on magpie
 * asking vendors. Chat never calls this.
 */
import { resolveConnection } from '../../connections/auth-resolver.js';
import { CredentialStore } from '../../auth/credential-store.js';
import { resolveAuthDir } from '../../auth/commands.js';
import type { CredentialValue } from '../../auth/types.js';
import type { WitanConfig } from '../../config/types.js';

export interface MagpieWindowView {
  name?: string;
  used?: number;
  resetsAt?: string;
  unit?: string;
  limit?: number;
  /** Magpie's `balance` (leftover the vendor stated). Not witan `remaining`. */
  balance?: number;
  unlimited?: boolean;
}

export interface MagpieAccountView {
  provider: string;
  name?: string;
  user?: string;
  windows: MagpieWindowView[];
}

export interface MagpieQuotaView {
  reported_by: 'magpie';
  /** Always unknown. A magpie report is not pool verification. */
  pool_state: 'unknown';
  accounts: MagpieAccountView[];
  /** The read produced no report. Not a zero balance. */
  unread?: string;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

/** Copy the window fields magpie actually emits. Unknown keys are dropped. */
export function parseMagpieQuotas(body: unknown): MagpieQuotaView {
  const empty = (unread: string): MagpieQuotaView => ({
    reported_by: 'magpie', pool_state: 'unknown', accounts: [], unread,
  });
  if (!body || typeof body !== 'object' || Array.isArray(body)) return empty('magpie quotas body was not an object');
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data)) return empty('magpie quotas body has no data array');
  const accounts: MagpieAccountView[] = [];
  for (const item of data) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const provider = text(rec.provider);
    if (!provider) continue;
    const windows: MagpieWindowView[] = [];
    const rawWindows = Array.isArray(rec.windows) ? rec.windows : [];
    for (const raw of rawWindows) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const win = raw as Record<string, unknown>;
      const view: MagpieWindowView = {};
      const name = text(win.name);
      if (name) view.name = name;
      const used = finite(win.used);
      if (used !== undefined) view.used = used;
      const resetsAt = text(win.resetsAt);
      if (resetsAt) view.resetsAt = resetsAt;
      const unit = text(win.unit);
      if (unit) view.unit = unit;
      const limit = finite(win.limit);
      if (limit !== undefined) view.limit = limit;
      const balance = finite(win.balance);
      if (balance !== undefined) view.balance = balance;
      if (win.unlimited === true) view.unlimited = true;
      windows.push(view);
    }
    const account: MagpieAccountView = { provider, windows };
    const name = text(rec.name);
    if (name) account.name = name;
    const user = text(rec.user);
    if (user) account.user = user;
    accounts.push(account);
  }
  return { reported_by: 'magpie', pool_state: 'unknown', accounts };
}

export function formatMagpieQuotaView(view: MagpieQuotaView): string[] {
  if (view.unread) return [`magpie 所报（未核验，池未知）: 未报（${view.unread}）`];
  const lines = ['magpie 所报（未核验，池未知）'];
  if (view.accounts.length === 0) {
    lines.push('  （无账号窗口）');
    return lines;
  }
  for (const account of view.accounts) {
    const who = [account.provider, account.name, account.user].filter(Boolean).join(' ');
    if (account.windows.length === 0) {
      lines.push(`  ${who}: （无窗口）`);
      continue;
    }
    for (const w of account.windows) {
      const parts: string[] = [];
      if (w.name) parts.push(`窗口 ${w.name}`);
      if (w.used !== undefined) parts.push(`已用 ${w.used}`);
      if (w.resetsAt) parts.push(`重置 ${w.resetsAt}`);
      if (w.unit) parts.push(`单位 ${w.unit}`);
      if (w.limit !== undefined) parts.push(`上限 ${w.limit}`);
      if (w.balance !== undefined) parts.push(`余额 ${w.balance}`);
      if (w.unlimited) parts.push('无上限');
      lines.push(`  ${who}: ${parts.join(' / ')}（magpie 所报）`);
    }
  }
  return lines;
}

export async function observeMagpieQuotas(
  endpoint: string,
  opts: { bearer?: string; timeoutMs?: number } = {},
): Promise<MagpieQuotaView> {
  const fail = (unread: string): MagpieQuotaView => ({
    reported_by: 'magpie', pool_state: 'unknown', accounts: [], unread,
  });
  let url: URL;
  try {
    const base = endpoint.endsWith('/') ? endpoint : `${endpoint}/`;
    url = new URL('/v1/magpie/quotas', base);
  } catch {
    return fail('endpoint is not a URL');
  }
  // kept=1 is magpie's cached snapshot. The unscoped call asks vendors.
  url.searchParams.set('kept', '1');
  const headers: Record<string, string> = { accept: 'application/json' };
  if (opts.bearer) headers.authorization = `Bearer ${opts.bearer}`;
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers,
      redirect: 'error',
      credentials: 'omit',
      signal: AbortSignal.timeout(opts.timeoutMs ?? 2000),
    });
    if (!res.ok) return fail(`HTTP ${res.status}`);
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      return fail('body was not JSON');
    }
    return parseMagpieQuotas(body);
  } catch (err) {
    const name = (err as Error).name;
    return fail(name === 'TimeoutError' || name === 'AbortError' ? 'timed out' : 'request failed');
  }
}

function bearerOf(value: CredentialValue | null | undefined): string | undefined {
  if (!value) return undefined;
  if (value.kind === 'api-key') return value.apiKey;
  if (value.kind === 'oauth') return value.accessToken;
  return undefined;
}

function lazyBearer(): (id: string) => string | undefined {
  let store: CredentialStore | undefined;
  let broken = false;
  return (id) => {
    if (broken) return undefined;
    try {
      store ??= new CredentialStore(resolveAuthDir());
      return bearerOf(store.load({ store: 'witan', id })?.value);
    } catch {
      broken = true;
      return undefined;
    }
  };
}

function quotaTargets(config: WitanConfig): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const participant of Object.values(config.participants)) {
    if (!participant || participant.transport !== 'gateway' || !participant.connection) continue;
    const conn = config.connections?.[participant.connection];
    if (!conn || conn.wire_protocol !== 'chat') continue;
    if (seen.has(conn.endpoint)) continue;
    seen.add(conn.endpoint);
    names.push(participant.connection);
  }
  return names;
}

/**
 * Lines for doctor and the post-run status print. Returns [] when the
 * config has no chat gateway connection, so non-magpie runs do no I/O.
 * Never throws. Not called from chat.
 */
export async function magpieQuotaStatusLines(
  config: WitanConfig,
  opts: { bearerFor?: (id: string) => string | undefined; timeoutMs?: number } = {},
): Promise<string[]> {
  const names = quotaTargets(config);
  if (names.length === 0) return [];
  const bearerFor = opts.bearerFor ?? lazyBearer();
  const lines: string[] = [];
  for (const name of names) {
    const conn = config.connections?.[name];
    if (!conn) continue;
    const resolved = resolveConnection(name, conn, config.auth, {
      credentialExists: (ref) => bearerFor(ref.id) !== undefined,
    });
    if (resolved.auth.state !== 'no-auth' && resolved.auth.state !== 'configured') {
      lines.push(...formatMagpieQuotaView({
        reported_by: 'magpie', pool_state: 'unknown', accounts: [], unread: 'auth not admissible',
      }));
      continue;
    }
    const bearer = resolved.auth.state === 'configured' ? bearerFor(resolved.auth.credentialRef.id) : undefined;
    if (resolved.auth.state === 'configured' && !bearer) {
      lines.push(...formatMagpieQuotaView({
        reported_by: 'magpie', pool_state: 'unknown', accounts: [], unread: 'credential missing',
      }));
      continue;
    }
    lines.push(...formatMagpieQuotaView(await observeMagpieQuotas(conn.endpoint, { bearer, timeoutMs: opts.timeoutMs })));
  }
  return lines;
}
