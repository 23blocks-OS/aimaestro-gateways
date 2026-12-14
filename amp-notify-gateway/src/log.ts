/** Logging: one short line per event, no stacks, no objects. */

export type Logger = Pick<Console, 'log' | 'warn' | 'error'>;

/** Collapse any thrown value to one line of at most 300 characters. */
export function errLine(err: unknown): string {
  const text = (err instanceof Error ? err.message : String(err)).replace(/\s+/g, ' ').trim();
  return text.length > 300 ? `${text.slice(0, 297)}...` : text;
}
