import type { SettingView } from './api-types';

/**
 * The Settings page's form logic: how the text of a field becomes the value to store. Pure, so it is tested without a page. The daemon
 * checks every value again (`DaemonSettings.set`); this only keeps a wrong value from being sent and says why.
 */

export type ParsedSetting = { ok: true; value: string | number } | { ok: false; error: string };

function rangeText({ minimum, maximum }: Pick<SettingView, 'minimum' | 'maximum'>): string {
  if (minimum !== undefined && maximum !== undefined) return `Enter a whole number from ${minimum} to ${maximum}.`;
  if (minimum !== undefined) return `Enter a whole number of ${minimum} or more.`;
  return maximum === undefined ? 'Enter a whole number.' : `Enter a whole number of ${maximum} or less.`;
}

/** The value a field's text stands for. Clearing a setting (back to its default) is a separate action, not an empty field. */
export function parseSettingInput(view: Pick<SettingView, 'type' | 'minimum' | 'maximum'>, input: string): ParsedSetting {
  if (view.type === 'string') return { ok: true, value: input };
  const text = input.trim(), value = Number(text);
  const fits = text !== '' && Number.isInteger(value) && value >= (view.minimum ?? -Infinity) && value <= (view.maximum ?? Infinity);
  return fits ? { ok: true, value } : { ok: false, error: rangeText(view) };
}

/** The text a field starts with for a stored value, which a file edited by hand can hold in any type; empty when none is set. */
export function inputText(value: unknown): string {
  if (value === undefined || value === null) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/** One line for a value in a list or a confirmation. */
export function displayValue(value: unknown): string {
  if (value === undefined) return 'not set';
  const text = value === '' ? '(empty)' : inputText(value);
  return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}
