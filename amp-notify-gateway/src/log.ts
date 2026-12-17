/** Logging: one short line per event, no stacks, no objects. */

export type Logger = Pick<Console, 'log' | 'warn' | 'error'>;

/**
 * One log line of at most `max` characters from any value. Control characters (ANSI escapes, CR, NUL, C1) become
 * spaces, so text from the provider or a host cannot forge log lines or drive the terminal that reads the log.
 */
export function oneLine(value: unknown, max: number): string {
  const text = String(value ?? '').replace(/[\s\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

/** Collapse any thrown value to one line of at most 300 characters. */
export function errLine(err: unknown): string {
  return oneLine(err instanceof Error ? err.message : err, 300);
}
