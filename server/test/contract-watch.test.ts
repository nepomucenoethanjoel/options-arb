import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContractWatcher, HYPERCALL_CONTRACTS, decodeWord, formatChanges, hypercallChecks } from '../src/contractWatch';

const word = (hexNoPrefix: string) => '0x' + hexNoPrefix.padStart(64, '0');
const addrWord = (a: string) => word(a.slice(2).toLowerCase());

describe('decodeWord', () => {
  it('reads addresses, integers and address arrays (sorted)', () => {
    expect(decodeWord(addrWord('0x96f17e6f7269cA4300a391514c109eBA70661674'), 'address')).toBe('0x96f17e6f7269ca4300a391514c109eba70661674');
    expect(decodeWord(word('1e'), 'uint')).toBe('30');
    const arr = '0x' + '20'.padStart(64, '0') + '2'.padStart(64, '0') + 'bb'.padStart(64, '0') + 'aa'.padStart(64, '0');
    expect(decodeWord(arr, 'addressArray')).toBe(`0x${'aa'.padStart(40, '0')},0x${'bb'.padStart(40, '0')}`);
  });
});

// Live state on 2026-12-06 (block 53,130,154), as the watcher decodes it.
const LIVE: Record<string, string> = {
  'exchange.impl': addrWord('0x5d559fa6ad779f5b4c3b726c2044e2fffc5ed02b'),
  'exchange.proxyAdmin': addrWord('0xab789b8c83d038b3551a01c35690d0d072f65eb9'),
  'exchange.proxyAdminOwner': addrWord(HYPERCALL_CONTRACTS.Timelock),
  'registry.proxyAdminOwner': addrWord(HYPERCALL_CONTRACTS.Timelock),
  'registry.impl': addrWord('0xf222421a93df1086e329503723b3cc4c30546c46'),
  'registry.proxyAdmin': addrWord('0x01893056b469f972c33ff4b9810341d897affeb7'),
  'accountBeacon.impl': addrWord('0x371de59a27d6f962ba750627ef0ec7034ae0334f'),
  'accountBeacon.owner': addrWord(HYPERCALL_CONTRACTS.Timelock),
  'optionBeacon.impl': addrWord('0x6d0c7a116f9561a8de692c23c4c11682738ed206'),
  'optionBeacon.owner': addrWord(HYPERCALL_CONTRACTS.Timelock),
  'factory.owner': addrWord(HYPERCALL_CONTRACTS.AdminSafe),
  'timelock.minDelay': word('1e'),
  'safe.threshold': word('2'),
  'safe.owners': '0x' + '20'.padStart(64, '0') + '3'.padStart(64, '0') + ['9f5ae18b93e5567738459d260d73b8b88b962595', '9ce9dc8b12e264f00e80f35326040c75201c38f3', '381f401acab6736389ebf01452cc8c62b817d601'].map((a) => a.padStart(64, '0')).join(''),
  'safe.nonce': word('48'),
};

function mockRpc(state: Record<string, string>, failKeys: string[] = []) {
  const checks = hypercallChecks(true);
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    const [p0, p1] = body.params;
    const c = checks.find((x) => (x.read.kind === 'slot' ? body.method === 'eth_getStorageAt' && x.target === p0 && x.read.slot === p1 : body.method === 'eth_call' && x.target === p0.to && x.read.data === p0.data));
    const result = c && !failKeys.includes(c.key) ? state[c.key] : undefined;
    return { ok: true, json: async () => (result ? { result } : { error: { message: 'boom' } }) } as Response;
  }));
}

const watcher = (notify: (t: string) => Promise<boolean>) =>
  new ContractWatcher({ venue: 'Hypercall', rpcUrl: 'http://rpc.test', checks: hypercallChecks(true), stateFile: join(mkdtempSync(join(tmpdir(), 'cw-')), 'state.json'), intervalMs: 60_000, notify });

describe('ContractWatcher', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('the first poll stores a baseline without alerting; an unchanged poll stays quiet', async () => {
    const notify = vi.fn(async () => true);
    const w = watcher(notify);
    mockRpc(LIVE);
    expect(await w.poll()).toEqual([]);
    expect(await w.poll()).toEqual([]);
    expect(notify).not.toHaveBeenCalled();
    expect(w.snapshot().values['timelock.minDelay']).toBe('30');
    expect(w.snapshot().values['safe.owners'].split(',')).toHaveLength(3);
  });

  it('an implementation upgrade or a signer change is reported as a CHANGE', async () => {
    const notify = vi.fn(async (_t: string) => true);
    const w = watcher(notify);
    mockRpc(LIVE);
    await w.poll();
    mockRpc({ ...LIVE, 'accountBeacon.impl': addrWord('0x' + 'ab'.repeat(20)), 'safe.threshold': word('1') });
    const changes = await w.poll();
    expect(changes.map((c) => c.key).sort()).toEqual(['accountBeacon.impl', 'safe.threshold']);
    const text = notify.mock.calls[0]![0];
    expect(text).toContain('Hypercall admin CHANGE');
    expect(text).toContain('Account implementation (every user account at once): 0x371de59a27d6f962ba750627ef0ec7034ae0334f → 0x' + 'ab'.repeat(20));
    expect(text).toContain('Admin multisig threshold: 2 → 1');
  });

  it('multisig activity alone is reported as activity, with the count', async () => {
    const notify = vi.fn(async (_t: string) => true);
    const w = watcher(notify);
    mockRpc(LIVE);
    await w.poll();
    mockRpc({ ...LIVE, 'safe.nonce': word('4a') });
    await w.poll();
    expect(notify.mock.calls[0]![0]).toContain('admin activity');
    expect(notify.mock.calls[0]![0]).toContain('72 → 74 (2 new admin transaction(s))');
  });

  it('an RPC failure on a check is not a change; an undelivered notice is re-sent next poll', async () => {
    const notify = vi.fn(async () => false);
    const w = watcher(notify);
    mockRpc(LIVE);
    await w.poll();
    mockRpc(LIVE, ['exchange.impl']);
    expect(await w.poll()).toEqual([]);
    expect(w.snapshot().lastError).toContain('exchange.impl');
    mockRpc({ ...LIVE, 'timelock.minDelay': word('0') });
    expect(await w.poll()).toHaveLength(1);
    expect(await w.poll()).toHaveLength(1); // not stored while undelivered
    expect(notify).toHaveBeenCalledTimes(2);
  });

  it('formats a mixed change list', () => {
    expect(formatChanges('Hypercall', [{ key: 'factory.owner', label: 'Factory owner', from: '0xa', to: '0xb' }])).toContain('⚠ Code or control changed');
  });
});
