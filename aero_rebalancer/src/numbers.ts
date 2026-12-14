// Numbers typed by people: in the app's fields and in the .env file.

/**
 * Parses "0,5" and "0.5", German thousands like "1.000" or "1.000,5" and English ones like "1,000.5".
 * Spaces are ignored. NaN for empty or invalid text.
 */
export function parseDecimal(text: string): number {
  let t = text.replace(/[\s  ]/g, '');
  if (!t) return NaN;
  const comma = t.lastIndexOf(',');
  const dot = t.lastIndexOf('.');
  if (comma >= 0 && dot >= 0) {
    // both: the last one is the decimal mark, the other one groups thousands
    t = comma > dot ? t.replace(/\./g, '').replace(',', '.') : t.replace(/,/g, '');
  } else if (comma >= 0) {
    if (t.indexOf(',') !== comma) return NaN; // "1,000,000" is ambiguous
    t = t.replace(',', '.');
  } else if (/^[1-9]\d{0,2}(\.\d{3})+$/.test(t)) {
    t = t.replace(/\./g, ''); // "1.000", "12.500": German thousands
  }
  return /^(\d+\.?\d*|\.\d+)$/.test(t) ? Number(t) : NaN;
}
