import { useState } from 'react';
import type { CashFit } from '@options-arb/shared';
import { parseCash, setCash, useCash } from '../cash';
import { fmtSize, usd } from '../format';

const TITLE =
  "What your cash can carry of this gap: contracts, and the profit after fees at that size. Cash per contract is the row's Capital figure (long premium plus the short's margin), which leaves some buffer over the bare minimum. Assumes the cash is on the right venues; venues' minimum order sizes are not checked.";

export function CashInput() {
  const cash = useCash();
  const [text, setText] = useState(cash != null ? String(cash) : '');
  return (
    <label className="cash" title="Ranks gaps by what they pay on this much cash. Kept in this browser only, never sent to the server. Empty = full sizes.">
      My cash ${' '}
      <input
        type="text"
        inputMode="decimal"
        placeholder="any"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          setCash(parseCash(e.target.value));
        }}
      />
    </label>
  );
}

/** One cell: profit with the owner's cash · contracts; a dash where the cash carries nothing that pays. */
export function CashFitValue({ fit }: { fit: CashFit | null }) {
  if (!fit) return <span className="muted">–</span>;
  if (!(fit.totalUsdc > 0)) {
    return (
      <span className="muted" title={fit.contracts > 0 ? 'At the size your cash carries, the fixed order fees take the profit' : 'Your cash does not carry 0.01 contracts'}>
        –
      </span>
    );
  }
  return (
    <span className="mono" title={TITLE}>
      <span className="pos">{usd(fit.totalUsdc, fit.totalUsdc < 100 ? 2 : 0)}</span>
      <span className="muted small"> · {fmtSize(fit.contracts)}</span>
    </span>
  );
}
