/**
 * Price-level alerts (PRICE_ALERTS): a notice when an underlying's cycle spot crosses a level
 * the owner set, e.g. near a position's danger zone. Informational — no signal or total uses it.
 * Each rule fires once on crossing and re-arms only after the spot moves back past the level by
 * the re-arm margin, so a price hovering at the level does not repeat the notice every cycle.
 */
export interface PriceAlertRule {
  underlying: string;
  op: '>=' | '<=';
  level: number;
  /** Optional free text shown with the alert. */
  note?: string;
}

/** "ANT>=150,ANT>=165:add margin,ANT<=100" → rules; malformed entries are dropped. */
export function parsePriceAlerts(raw: string | undefined): PriceAlertRule[] {
  if (!raw) return [];
  const rules: PriceAlertRule[] = [];
  for (const part of raw.split(',')) {
    const m = /^\s*([A-Za-z0-9]+)\s*(>=|<=)\s*([0-9]*\.?[0-9]+)\s*(?::(.*))?$/.exec(part);
    if (!m) continue;
    const level = Number(m[3]);
    if (!(level > 0)) continue;
    rules.push({ underlying: m[1]!.toUpperCase(), op: m[2] as '>=' | '<=', level, ...(m[4]?.trim() ? { note: m[4].trim() } : {}) });
  }
  return rules;
}

export const ruleKey = (r: PriceAlertRule): string => `${r.underlying}${r.op}${r.level}`;

export interface PriceAlertHit {
  key: string;
  rule: PriceAlertRule;
  spot: number;
}

export class PriceAlertWatcher {
  private readonly fired = new Set<string>();

  constructor(
    private readonly rules: PriceAlertRule[],
    private readonly rearmPct = 0.01,
  ) {}

  /** Rules the spots cross now and that are armed; also re-arms rules the price has moved back from. */
  due(spots: Record<string, number | null | undefined>): PriceAlertHit[] {
    const hits: PriceAlertHit[] = [];
    for (const rule of this.rules) {
      const spot = spots[rule.underlying];
      if (spot == null || !Number.isFinite(spot)) continue;
      const key = ruleKey(rule);
      const crossed = rule.op === '>=' ? spot >= rule.level : spot <= rule.level;
      const backOff = rule.op === '>=' ? spot < rule.level * (1 - this.rearmPct) : spot > rule.level * (1 + this.rearmPct);
      if (this.fired.has(key)) {
        if (backOff) this.fired.delete(key);
        continue;
      }
      if (crossed) hits.push({ key, rule, spot });
    }
    return hits;
  }

  /** Call after a notice was delivered: the rule stays quiet until it re-arms. */
  markFired(key: string): void {
    this.fired.add(key);
  }
}

export function formatPriceAlert(h: PriceAlertHit): string {
  const dir = h.rule.op === '>=' ? 'at or above' : 'at or below';
  const digits = h.spot >= 100 ? 2 : 4;
  return `🔔 PRICE — ${h.rule.underlying} ${h.spot.toFixed(digits)} is ${dir} your ${h.rule.level} level${h.rule.note ? ` · ${h.rule.note}` : ''}`;
}
