import { fetchWithTimeout } from './util';

const URL = 'https://www.okx.com/api/v5/market/index-tickers?instId=USDT-USD';
/** A reading outside this band is a bad payload, not a price. */
const BAND: readonly [number, number] = [0.5, 1.5];

/**
 * USD per USDT from OKX's public USDT-USD index (row 129): the level gap between venues that settle crypto on
 * USDT prices and those that settle on USD ones. The last good reading is kept through failed reads — the rate
 * moves a few bps a day, and no rate at all would put the gap back into displayed edge.
 */
export class UsdtRate {
  private value: number | null = null;
  private readAt = 0;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly refreshMs = 60_000,
    private readonly read: () => Promise<unknown> = async () => {
      const res = await fetchWithTimeout(URL, { headers: { Accept: 'application/json' } }, 3_000);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    },
  ) {}

  latest(): number | null {
    return this.value;
  }

  /** Never throws; one read in flight. Await it only while `latest()` is null. */
  refresh(now = Date.now()): Promise<void> {
    if (this.inFlight) return this.inFlight;
    if (this.value != null && now - this.readAt < this.refreshMs) return Promise.resolve();
    this.inFlight = this.read()
      .then((raw) => {
        const px = Number((raw as { data?: { idxPx?: string }[] } | null)?.data?.[0]?.idxPx);
        if (!(px > BAND[0] && px < BAND[1])) throw new Error(`unusable price ${px}`);
        this.value = px;
        this.readAt = now;
      })
      .catch((err) => console.warn('[usdt-rate] read failed:', err instanceof Error ? err.message : err))
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }
}
