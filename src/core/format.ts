/** Indian-style money formatting: ₹2,000 · ₹45 Lakh · ₹1.5 Cr */
export function formatInr(amount: number): string {
  if (amount >= 1_00_00_000) return `₹${trim(amount / 1_00_00_000)} Cr`;
  if (amount >= 1_00_000) return `₹${trim(amount / 1_00_000)} Lakh`;
  return `₹${amount.toLocaleString('en-IN')}`;
}

/** Compact form for chips: ₹30K */
export function formatInrShort(amount: number): string {
  if (amount >= 1_00_000) return formatInr(amount);
  if (amount >= 1000) return `₹${trim(amount / 1000)}K`;
  return `₹${amount}`;
}

function trim(n: number): string {
  return (Math.round(n * 100) / 100).toString();
}

/** Parses "1.5 cr", "45 lakh", "2,000", "30k" into rupees. Returns undefined if unclear. */
export function parseInr(input: string): number | undefined {
  const s = input.toLowerCase().replace(/[,₹\s]/g, '').replace(/rs\.?|inr/g, '');
  const m = /^(\d+(?:\.\d+)?)(cr|crore|crores|l|lac|lakh|lakhs|k|thousand)?$/.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2] ?? '';
  if (unit.startsWith('c')) return Math.round(n * 1_00_00_000);
  if (unit.startsWith('l')) return Math.round(n * 1_00_000);
  if (unit === 'k' || unit === 'thousand') return Math.round(n * 1000);
  return Math.round(n);
}

/** Removes any line that states money, so prices in AI-written text only ever come from the database. */
export function stripMoney(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/₹|\brs\.?\s?\d|\b\d[\d,.]*\s*(lakh|lac|crore|cr|k)\b|rupaye|rupees/i.test(line))
    .join('\n')
    .trim();
}

/** "917985720515" → "+91 79857 20515" (other numbers: "+" and the digits). */
export function formatPhone(number: string): string {
  const d = number.replace(/\D/g, '');
  return d.length === 12 && d.startsWith('91') ? `+91 ${d.slice(2, 7)} ${d.slice(7)}` : `+${d}`;
}
