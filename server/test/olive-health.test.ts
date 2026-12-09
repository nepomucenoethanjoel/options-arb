import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/adapters/olive/onchain', async (orig) => ({ ...(await orig<typeof import('../src/adapters/olive/onchain')>()), getPythSpot: async () => null }));
const { OliveAdapter } = await import('../src/adapters/olive');

// auto mode (REST advisory, on-chain + market file as the value source), as on the box.
const adapter = () => {
  const a = new OliveAdapter({
    apiBase: 'http://127.0.0.1:1', apiKey: '', mode: 'auto', staleMs: 60_000, rpcUrl: 'http://127.0.0.1:1',
    tokenRateApr: 0, usdcRateApr: 0, rateOverrides: {}, oliveMaxTenorDays: 400, volOverrides: {}, strikeBoundSigmas: 0,
  });
  const listedFile = { venue: 'olive', underlying: 'BTC', spot: 48_000, vol: 0.5, rates: null, poolAddress: null };
  (a as any).getMarketFile = async (u: string) => (u === 'BTC' ? listedFile : null);
  (a as any).onchain.readModelVol = async (sym: string) =>
    sym === 'SOL' ? { vol: null, reason: 'keeper_inactive', oracle: { exists: true } } : { vol: null, reason: 'no_account', oracle: { exists: false } };
  return a;
};

describe('Olive health with underlyings Olive does not list', () => {
  it('an unlisted underlying priced last leaves Olive ok', async () => {
    const a = adapter();
    await a.getMarketState('BTC');
    await a.getMarketState('US500'); // no market file, no vol-oracle account
    expect(a.getHealth().status).toBe('ok');
    expect(a.getHealth().detail).not.toContain('model_vol_unavailable');
  });

  it('a listed market without model vol still reports stale', async () => {
    const a = adapter();
    await a.getMarketState('BTC');
    await a.getMarketState('SOL'); // has an oracle account, keeper inactive, no market file
    expect(a.getHealth().status).toBe('stale');
    expect(a.getHealth().detail).toContain('model_vol_unavailable_keeper_inactive');
  });
});
