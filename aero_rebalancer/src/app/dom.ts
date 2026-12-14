// Small DOM helpers for the app. Text always goes in as text (never as HTML), so data from the chain cannot
// inject markup.
import { parseDecimal } from '../numbers.ts';

export type Child = Node | string | number | null | undefined | false;
type Handler<E extends Event = Event> = (event: E) => void;

export interface Attrs {
  class?: string;
  id?: string;
  type?: string;
  value?: string;
  placeholder?: string;
  title?: string;
  name?: string;
  for?: string;
  rows?: number;
  min?: string;
  max?: string;
  step?: string;
  inputmode?: string;
  autocomplete?: string;
  disabled?: boolean;
  checked?: boolean;
  selected?: boolean;
  spellcheck?: boolean;
  role?: string;
  'aria-label'?: string;
  'data-id'?: string;
  onclick?: Handler<MouseEvent>;
  oninput?: Handler;
  onchange?: Handler;
  onkeydown?: Handler<KeyboardEvent>;
}

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === null) continue;
    if (key.startsWith('on') && typeof value === 'function') {
      element.addEventListener(key.slice(2), value as EventListener);
    } else if (key === 'class') {
      element.className = String(value);
    } else if (key === 'value') {
      (element as unknown as HTMLInputElement).value = String(value);
    } else if (key === 'checked' || key === 'disabled' || key === 'selected') {
      (element as unknown as Record<string, boolean>)[key] = Boolean(value);
    } else if (key === 'spellcheck') {
      element.spellcheck = Boolean(value);
    } else if (typeof value === 'boolean') {
      if (value) element.setAttribute(key, '');
    } else {
      element.setAttribute(key, String(value));
    }
  }
  append(element, children);
  return element;
}

export function append(parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    parent.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
  }
}

export function clear(element: Element): void {
  while (element.firstChild) element.removeChild(element.firstChild);
}

// ------------------------------------------------------------------ formatting (German)

export function num(value: number | undefined, digits = 2): string {
  if (value === undefined || !Number.isFinite(value)) return '–';
  return value.toLocaleString('de-DE', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
}

export function price(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '–';
  // always six significant digits, so the bounds of a range line up (3.108,83 – 3.203,50)
  return value.toLocaleString('de-DE', { minimumSignificantDigits: 6, maximumSignificantDigits: 6 });
}

export function amount(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return '–';
  if (value !== 0 && Math.abs(value) < 0.000001) return '< 0,000001';
  return value.toLocaleString('de-DE', { maximumSignificantDigits: 6 });
}

export function money(value: number | undefined, unit = 'USD', signed = false): string {
  if (value === undefined || !Number.isFinite(value)) return '–';
  const sign = signed && value > 0 ? '+' : value < 0 ? '−' : '';
  const abs = Math.abs(value);
  const text = abs.toLocaleString('de-DE', {
    minimumFractionDigits: unit === 'USD' ? 2 : 0,
    maximumFractionDigits: unit === 'USD' ? 2 : 6,
  });
  return unit === 'USD' ? `${sign}${text} $` : `${sign}${text} ${unit}`;
}

export function percent(value: number | undefined, signed = false): string {
  if (value === undefined || !Number.isFinite(value)) return '–';
  const sign = signed && value > 0 ? '+' : value < 0 ? '−' : '';
  const abs = Math.abs(value);
  const digits = abs >= 100 ? 0 : abs >= 10 ? 1 : 2;
  return `${sign}${abs.toLocaleString('de-DE', { maximumFractionDigits: digits })} %`;
}

export function time(at: number | undefined): string {
  if (!at) return '–';
  return new Date(at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit' });
}

/** Time with seconds, for values that are read again every few seconds. */
export function clock(at: number | undefined): string {
  if (!at) return '–';
  return new Date(at).toLocaleTimeString('de-DE', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function dateTime(at: number | undefined): string {
  if (!at) return '–';
  return new Date(at).toLocaleString('de-DE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** "vor 3 h", "in 21 min" */
export function relative(at: number | undefined, now = Date.now()): string {
  if (!at) return '–';
  const diff = at - now;
  const abs = Math.abs(diff);
  const minutes = Math.round(abs / 60_000);
  const text =
    minutes < 1 ? 'weniger als 1 min' : minutes < 90 ? `${minutes} min` : abs < 48 * 3_600_000 ? `${Math.round(abs / 3_600_000)} h` : `${Math.round(abs / 86_400_000)} Tagen`;
  return diff >= 0 ? `in ${text}` : `vor ${text}`;
}

export function shortAddress(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

/** Parses a German or English decimal number ("0,5", "0.5", "1.000"); NaN if empty or invalid. */
export function parseNumber(text: string): number {
  return parseDecimal(text);
}

/** A number for an input field: German decimal comma, no thousands dots (they would be read back wrongly). */
export function numInput(value: number, digits = 2): string {
  return value.toLocaleString('de-DE', { maximumFractionDigits: digits, useGrouping: false });
}
