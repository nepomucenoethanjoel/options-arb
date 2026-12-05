import { describe, expect, it } from 'vitest';
import { PriceAlertWatcher, formatPriceAlert, parsePriceAlerts } from '../src/priceAlerts';

describe('PRICE_ALERTS parsing', () => {
  it('reads levels, directions and notes; drops malformed entries', () => {
    expect(parsePriceAlerts('ANT>=150, ant>=165:close the calls,ANT<=100,junk,BTC>=abc,ETH<=0')).toEqual([
      { underlying: 'ANT', op: '>=', level: 150 },
      { underlying: 'ANT', op: '>=', level: 165, note: 'close the calls' },
      { underlying: 'ANT', op: '<=', level: 100 },
    ]);
    expect(parsePriceAlerts(undefined)).toEqual([]);
    expect(parsePriceAlerts('')).toEqual([]);
  });
});

describe('PriceAlertWatcher', () => {
  const rules = parsePriceAlerts('ANT>=150,ANT<=100');

  it('fires once on crossing, stays quiet while the price hovers, re-arms after moving back 1%', () => {
    const w = new PriceAlertWatcher(rules, 0.01);
    expect(w.due({ ANT: 127 })).toEqual([]);
    const [hit] = w.due({ ANT: 150.4 });
    expect(hit).toMatchObject({ key: 'ANT>=150', spot: 150.4 });
    w.markFired(hit!.key);
    expect(w.due({ ANT: 151 })).toEqual([]);
    expect(w.due({ ANT: 149 })).toEqual([]); // inside the 1% margin: still quiet, not re-armed
    expect(w.due({ ANT: 150.2 })).toEqual([]);
    expect(w.due({ ANT: 148 })).toEqual([]); // below 148.5: re-armed
    expect(w.due({ ANT: 150.1 }).map((h) => h.key)).toEqual(['ANT>=150']);
  });

  it('an undelivered notice stays due next cycle', () => {
    const w = new PriceAlertWatcher(rules);
    expect(w.due({ ANT: 99 }).map((h) => h.key)).toEqual(['ANT<=100']);
    expect(w.due({ ANT: 99 }).map((h) => h.key)).toEqual(['ANT<=100']);
  });

  it('ignores underlyings without a spot this cycle', () => {
    expect(new PriceAlertWatcher(rules).due({ BTC: 60000, ANT: null })).toEqual([]);
  });

  it('formats the notice', () => {
    expect(formatPriceAlert({ key: 'ANT>=165', rule: { underlying: 'ANT', op: '>=', level: 165, note: 'close the calls' }, spot: 165.234 }))
      .toBe('🔔 PRICE — ANT 165.23 is at or above your 165 level · close the calls');
  });
});
