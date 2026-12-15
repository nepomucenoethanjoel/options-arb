import type { Signal } from './types';

/** Flags that make a row's quoted prices untradeable as shown. */
export const NON_EXECUTABLE_FLAGS: ReadonlySet<string> = new Set([
  // one_sided / thin_book are judged on the side each leg trades; wide_book is informational (row 108).
  'no_book', 'one_sided', 'thin_book', 'stale', 'mismatched_legs', 'trading_cutoff',
  // The venue trades this leg only inside a spread (Callput, DATA_SOURCES row 87): a single-option quote is not a fill.
  'spread_only',
]);

/** Flags that keep a row out of headline totals/counts (still shown in the table). */
export const HEADLINE_BLOCKING_FLAGS: ReadonlySet<string> = new Set([
  // index_drift (a leg's venue index >0.5% off the other venues', row 110) is informational: the quotes fill,
  // the gap closes when the index catches up — the lasting-gap lane labels it.
  // price_distortion (a book far off its own mark) is informational since 2026-12-13: that book is the
  // mispricing — the owner sold 500 ANT 110-P into a Derive bid far over its mark (row 108).
  ...NON_EXECUTABLE_FLAGS, 'fill_model_skipped',
  // Unproven fillability: lifted per venue only with live-fill evidence. single_maker was lifted on
  // 2026-12-13: the owner fills one maker's RFQ quotes at size (row 108).
  'indicative_quote',
  // A venue the user cannot trade (REFERENCE_VENUES): shown for reference, never headline.
  'reference_venue',
  // A venue that publishes no quote size (Callput): tradable, but the clip is unknown.
  'size_unknown',
  // Stock underlyings outside the NYSE session; an Olive wrapper (xStock, PAXG)
  // hedged with a different instrument (the stock, XAUT) — unverified basis.
  'market_closed', 'wrapper_basis',
  // Olive's demand surface (row 99) could not be read: its markup and push are unknown, so the Olive price is a floor.
  'demand_surface_unknown',
]);

type ClipFields = Pick<Signal, 'totalNetUsdc' | 'expectedTotalNetUsdc' | 'maxExecutableSize'> &
  Partial<Pick<Signal, 'bestClipSize' | 'bestClipExpectedTotalUsdc'>>;

/**
 * The clip total a fill would actually net: when the marginal-fill model
 * priced the clip's own rate impact, the lower of quote and expected —
 * fills can only hurt the buyer of the cheap leg. When the fill model found
 * a better (smaller) clip, that clip's expected total: it is the same
 * model at a smaller size, and never above the quoted full-clip total
 * (per-contract net only falls with size).
 */
export function honestTotalNetUsdc(s: Partial<ClipFields> & Pick<Signal, 'totalNetUsdc' | 'expectedTotalNetUsdc'>): number | null {
  if (s.bestClipExpectedTotalUsdc != null && s.bestClipSize != null && s.expectedTotalNetUsdc != null) {
    return Math.min(s.totalNetUsdc ?? s.bestClipExpectedTotalUsdc, Math.max(s.expectedTotalNetUsdc, s.bestClipExpectedTotalUsdc));
  }
  if (s.expectedTotalNetUsdc != null) return Math.min(s.totalNetUsdc ?? s.expectedTotalNetUsdc, s.expectedTotalNetUsdc);
  return s.totalNetUsdc;
}

/** The clip size honestTotalNetUsdc refers to. */
export function honestClipSize(s: Partial<ClipFields>): number | null {
  if (s.bestClipExpectedTotalUsdc != null && s.bestClipSize != null && s.expectedTotalNetUsdc != null && s.bestClipExpectedTotalUsdc > s.expectedTotalNetUsdc) {
    return s.bestClipSize;
  }
  return s.maxExecutableSize ?? null;
}

/** Both legs are user-executable: the sell venue lets users short (not an LP-only role). */
export function isTwoLegExecutable(s: Pick<Signal, 'buyVenue' | 'sellVenue' | 'flags'>): boolean {
  return s.buyVenue != null && s.sellVenue != null && !s.flags.includes('direction_limited');
}

/** Profitable at the honest clip total on a clean (headline-eligible) row. */
export function isHeadlineProfitable(s: Signal): boolean {
  const total = honestTotalNetUsdc(s);
  return (
    s.isProfitable &&
    s.netAfterCapitalUsdc != null &&
    total != null &&
    total > 0 &&
    !s.flags.some((f) => HEADLINE_BLOCKING_FLAGS.has(f))
  );
}
