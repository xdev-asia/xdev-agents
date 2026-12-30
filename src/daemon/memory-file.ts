/**
 * A memory as a file: Markdown with a head, in the format that Claude Code keeps its own memories in, with a few fields more. Each value
 * that needs quotes is written as JSON, which YAML reads too, so the files are of use without this app.
 */
import { createHash } from 'node:crypto';
import { fold } from './memory-search';
import { memoryLimits, memoryTypes, type Memory, type MemoryType, type MemoryWriter } from './memory-types';

/** One line without control characters: a text of an agent must not begin a line of its own in what another one reads. */
export const oneLine = (text: string): string => text.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ').trim();

/** The name of a memory, which is the name of its file: no separators, dots or devices of Windows. Empty when nothing is left of it. */
export function slug(name: string): string {
  const plain = fold(name).replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, memoryLimits.name).replace(/-+$/, '');
  return /^(con|prn|aux|nul|com\d|lpt\d)$/.test(plain) ? `${plain}-memory` : plain;
}

type Content = Pick<Memory, 'description' | 'type' | 'text' | 'state'>;
const versions = new WeakMap<Content, string>();

/** Which state of a memory it is: another one after each change of what it says. A memory is never changed in place, so it is counted once. */
export function versionOf(memory: Content): string {
  const known = versions.get(memory);
  if (known) return known;
  const { description, type, text, state } = memory;
  const version = createHash('sha256').update(JSON.stringify([state, type, description, text])).digest('hex').slice(0, 12);
  versions.set(memory, version);
  return version;
}

export function writeMemory(memory: Memory): string {
  const { name, description, type, state, by, corrected, checked, reason, text } = memory;
  return [
    '---', `name: ${name}`, `description: ${JSON.stringify(description)}`, `type: ${type}`, `state: ${state}`, `by: ${JSON.stringify(by)}`,
    ...(corrected ? ['corrected: true'] : []), ...(checked ? [`checked: ${checked}`] : []), ...(reason ? [`reason: ${JSON.stringify(reason)}`] : []),
    '---', '', text, ''
  ].join('\n');
}

function scalar(raw: string): unknown {
  if (/^["{[]/.test(raw)) { try { return JSON.parse(raw); } catch { /* it only begins like one */ } }
  return /^'.*'$/.test(raw) ? raw.slice(1, -1).replaceAll("''", "'") : raw;
}

const isType = (value: unknown): value is MemoryType => memoryTypes.includes(value as MemoryType);

function writer(value: unknown): MemoryWriter {
  const { person, agent, account, task, at, takenFrom } = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>;
  const text = (item: unknown): item is string => typeof item === 'string';
  if (text(agent) && text(account)) return { agent, account, ...(text(task) ? { task } : {}), at: text(at) ? at : '' };
  // One that was put there by hand is the person's.
  return { person: true, at: person && text(at) ? at : '', ...(text(takenFrom) ? { takenFrom } : {}) };
}

/** What a file says, also one of Claude Code or one that was written by hand; undefined when it is no memory. `name` is that of the file. */
export function readMemory(file: string, name: string): Memory | undefined {
  const parts = /^\uFEFF?---\n([\s\S]*?)\n---(?:\n|$)([\s\S]*)$/.exec(file.replaceAll('\r\n', '\n'));
  if (!parts) return undefined;
  const head: Record<string, unknown> = {};
  for (const line of parts[1].split('\n')) {
    const field = /^\s*([A-Za-z_]+):\s+(.*?)\s*$/.exec(line);
    if (field && !(field[1] in head)) head[field[1]] = scalar(field[2]);
  }
  const { description, type, state = 'accepted', checked, reason } = head;
  if (typeof description !== 'string' || !oneLine(description) || (state !== 'accepted' && state !== 'retired')) return undefined;
  return {
    name, description: oneLine(description), type: isType(type) ? type : 'project', state, by: writer(head.by), ...(head.corrected === 'true' ? { corrected: true as const } : {}),
    ...(typeof checked === 'string' && checked ? { checked } : {}), ...(typeof reason === 'string' && reason ? { reason: oneLine(reason) } : {}), text: parts[2].trim()
  };
}
