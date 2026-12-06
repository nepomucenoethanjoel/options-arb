import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fetchWithTimeout } from './util';

/**
 * Admin-change watcher for a venue's contracts (DATA_SOURCES row 103): reads the
 * values that decide who can move or rewrite user funds — proxy implementations
 * and admins, beacon implementations, owners, the timelock delay, the admin
 * multisig's signers, threshold and executed-transaction count — and sends one
 * notice per poll listing every value that changed since the last stored
 * snapshot. The snapshot is kept in a file so a change made while the process
 * was down is still reported. Informational; nothing priced depends on it.
 */
export type WatchRead =
  | { kind: 'slot'; slot: string; decode: 'address' }
  | { kind: 'call'; data: string; decode: 'address' | 'uint' | 'addressArray' };

export interface WatchCheck {
  key: string;
  label: string;
  target: string;
  read: WatchRead;
}

/** EIP-1967 implementation / admin storage slots. */
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103';
const SEL = { owner: '0x8da5cb5b', implementation: '0x5c60da1b', getMinDelay: '0xf27a0c92', getThreshold: '0xe75235b8', getOwners: '0xa0e67e2b', nonce: '0xaffed0e0' };

/** Hypercall Mainnet Alpha on HyperEVM (docs.hypercall.xyz/docs/contracts, 2026-12-04; row 103). */
export const HYPERCALL_CONTRACTS = {
  Exchange: '0xE6b7FaA216cabb2b38B392f577C9c826378b2240',
  OptionRegistry: '0x8C8efdd5F78C25215d03c8BbD5D1f6f0F1BB0598',
  AccountBeacon: '0x1b96D6a48d1fB34dC45953697414656D2851Ca93',
  OptionTokenBeacon: '0xfb320352B25Dba7f139EA9Bf8966891CCa12dC35',
  Factory: '0x2CeeAC2E032e4cCb05FF744619BfAb8cC75efE1b',
  Timelock: '0x96f17e6f7269cA4300a391514c109eBA70661674',
  AdminSafe: '0xF741246D2e0ADD4EFa7e88BE0961cccf3562b502',
  /** ProxyAdmins read from the proxies' EIP-1967 admin slots on 2026-12-06 (not in the docs). */
  ExchangeProxyAdmin: '0xab789b8c83d038b3551a01c35690d0d072f65eb9',
  RegistryProxyAdmin: '0x01893056b469f972c33ff4b9810341d897affeb7',
} as const;

export function hypercallChecks(includeSafeNonce = true): WatchCheck[] {
  const c = HYPERCALL_CONTRACTS;
  const checks: WatchCheck[] = [
    { key: 'exchange.impl', label: 'Exchange implementation (the code holding the exchange logic)', target: c.Exchange, read: { kind: 'slot', slot: IMPL_SLOT, decode: 'address' } },
    { key: 'exchange.proxyAdmin', label: 'Exchange proxy admin', target: c.Exchange, read: { kind: 'slot', slot: ADMIN_SLOT, decode: 'address' } },
    { key: 'registry.impl', label: 'Option Registry implementation', target: c.OptionRegistry, read: { kind: 'slot', slot: IMPL_SLOT, decode: 'address' } },
    { key: 'exchange.proxyAdminOwner', label: 'Exchange proxy admin owner', target: c.ExchangeProxyAdmin, read: { kind: 'call', data: SEL.owner, decode: 'address' } },
    { key: 'registry.proxyAdmin', label: 'Option Registry proxy admin', target: c.OptionRegistry, read: { kind: 'slot', slot: ADMIN_SLOT, decode: 'address' } },
    { key: 'registry.proxyAdminOwner', label: 'Option Registry proxy admin owner', target: c.RegistryProxyAdmin, read: { kind: 'call', data: SEL.owner, decode: 'address' } },
    { key: 'accountBeacon.impl', label: 'Account implementation (every user account at once)', target: c.AccountBeacon, read: { kind: 'call', data: SEL.implementation, decode: 'address' } },
    { key: 'accountBeacon.owner', label: 'Account beacon owner', target: c.AccountBeacon, read: { kind: 'call', data: SEL.owner, decode: 'address' } },
    { key: 'optionBeacon.impl', label: 'Option token implementation', target: c.OptionTokenBeacon, read: { kind: 'call', data: SEL.implementation, decode: 'address' } },
    { key: 'optionBeacon.owner', label: 'Option token beacon owner', target: c.OptionTokenBeacon, read: { kind: 'call', data: SEL.owner, decode: 'address' } },
    { key: 'factory.owner', label: 'Factory owner', target: c.Factory, read: { kind: 'call', data: SEL.owner, decode: 'address' } },
    { key: 'timelock.minDelay', label: 'Timelock minimum delay (seconds)', target: c.Timelock, read: { kind: 'call', data: SEL.getMinDelay, decode: 'uint' } },
    { key: 'safe.threshold', label: 'Admin multisig threshold', target: c.AdminSafe, read: { kind: 'call', data: SEL.getThreshold, decode: 'uint' } },
    { key: 'safe.owners', label: 'Admin multisig signers', target: c.AdminSafe, read: { kind: 'call', data: SEL.getOwners, decode: 'addressArray' } },
  ];
  if (includeSafeNonce) checks.push({ key: 'safe.nonce', label: 'Admin multisig executed transactions', target: c.AdminSafe, read: { kind: 'call', data: SEL.nonce, decode: 'uint' } });
  return checks;
}

export function decodeWord(hex: string, decode: WatchRead['decode']): string {
  const h = hex.startsWith('0x') ? hex.slice(2) : hex;
  if (decode === 'address') return '0x' + h.slice(-40).toLowerCase();
  if (decode === 'uint') return BigInt('0x' + (h || '0')).toString();
  // addressArray: offset word, length word, then one address per word
  const n = Number(BigInt('0x' + h.slice(64, 128)));
  return Array.from({ length: n }, (_, i) => '0x' + h.slice(128 + i * 64 + 24, 128 + (i + 1) * 64).toLowerCase()).sort().join(',');
}

export type Snapshot = Record<string, string>;

export interface ContractChange { key: string; label: string; from: string; to: string }

export function diffSnapshots(prev: Snapshot, next: Snapshot, checks: WatchCheck[]): ContractChange[] {
  const out: ContractChange[] = [];
  for (const c of checks) {
    if (!(c.key in prev) || !(c.key in next)) continue;
    if (prev[c.key] !== next[c.key]) out.push({ key: c.key, label: c.label, from: prev[c.key]!, to: next[c.key]! });
  }
  return out;
}

export function formatChanges(venue: string, changes: ContractChange[]): string {
  const lines = changes.map((c) => (c.key === 'safe.nonce'
    ? `• ${c.label}: ${c.from} → ${c.to} (${BigInt(c.to) - BigInt(c.from)} new admin transaction(s))`
    : `• ${c.label}: ${c.from} → ${c.to}`));
  const onlyNonce = changes.every((c) => c.key === 'safe.nonce');
  return [
    `🛡 CONTRACTS — ${venue} admin ${onlyNonce ? 'activity' : 'CHANGE'}`,
    ...lines,
    onlyNonce ? 'The admin multisig executed transactions; no watched code or key changed.' : '⚠ Code or control changed — check the venue’s announcements before adding funds.',
  ].join('\n');
}

export interface ContractWatcherOptions {
  venue: string;
  rpcUrl: string;
  checks: WatchCheck[];
  stateFile: string;
  intervalMs: number;
  notify: (text: string) => Promise<boolean>;
}

export class ContractWatcher {
  private timer: NodeJS.Timeout | null = null;
  private current: Snapshot = {};
  lastPollAt: number | null = null;
  lastError: string | null = null;

  constructor(private readonly opts: ContractWatcherOptions) {}

  private async read(c: WatchCheck): Promise<string> {
    const params = c.read.kind === 'slot' ? [c.target, c.read.slot, 'latest'] : [{ to: c.target, data: c.read.data }, 'latest'];
    const res = await fetchWithTimeout(this.opts.rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: c.read.kind === 'slot' ? 'eth_getStorageAt' : 'eth_call', params }),
    });
    const j = (await res.json()) as { result?: string; error?: unknown };
    if (typeof j.result !== 'string' || j.result === '0x') throw new Error(`${c.key}: ${JSON.stringify(j.error ?? j.result)}`);
    return decodeWord(j.result, c.read.decode);
  }

  private loadStored(): Snapshot | null {
    try {
      return existsSync(this.opts.stateFile) ? (JSON.parse(readFileSync(this.opts.stateFile, 'utf8')) as Snapshot) : null;
    } catch {
      return null;
    }
  }

  /** One pass: read every check; a value that fails to read keeps its stored value (no alert on RPC errors). */
  async poll(): Promise<ContractChange[]> {
    const stored = this.loadStored();
    const next: Snapshot = { ...(stored ?? {}) };
    const errors: string[] = [];
    for (const c of this.opts.checks) {
      try {
        next[c.key] = await this.read(c);
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }
    this.lastPollAt = Date.now();
    this.lastError = errors.length ? errors.join('; ') : null;
    this.current = next;
    if (!stored) {
      writeFileSync(this.opts.stateFile, JSON.stringify(next, null, 1));
      return [];
    }
    const changes = diffSnapshots(stored, next, this.opts.checks);
    // Store only after the notice is delivered, so an undelivered change is re-sent next poll.
    if (changes.length === 0 || (await this.opts.notify(formatChanges(this.opts.venue, changes)))) {
      writeFileSync(this.opts.stateFile, JSON.stringify(next, null, 1));
    }
    return changes;
  }

  snapshot(): { venue: string; values: Snapshot; lastPollAt: number | null; lastError: string | null } {
    return { venue: this.opts.venue, values: this.current, lastPollAt: this.lastPollAt, lastError: this.lastError };
  }

  start(): void {
    const run = () => { void this.poll().catch((err) => { this.lastError = err instanceof Error ? err.message : String(err); }); };
    run();
    this.timer = setInterval(run, this.opts.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
