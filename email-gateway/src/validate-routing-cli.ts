/**
 * `--validate-routing <file|-> [--credentials <name,name>]` (G3): the gateway's own check of a routing file, with no
 * server started. Prints one JSON line, { ok, errors: [{ scope, name?, message }] }; exit 0 when ok, 1 when refused,
 * 2 for a usage error. "-" reads the file from stdin, so a caller can check a file before it writes it.
 */
import { readFileSync } from 'fs';
import { parseYamlText } from './config.js';
import { validateRouting } from './mail-config.js';

export function runValidateRouting(args: string[], readStdin = () => readFileSync(0, 'utf-8')): { code: number; out: string } {
  const usage = (message: string) => ({ code: 2, out: JSON.stringify({ ok: false, errors: [{ scope: 'file', message }] }) });
  const [file, ...rest] = args;
  if (!file) return usage('usage: --validate-routing <file|-> [--credentials <name,name>]');
  let names: string[] | undefined;
  if (rest.length) {
    if (rest[0] !== '--credentials' || rest.length !== 2) return usage(`unknown arguments: ${rest.join(' ')}`);
    names = rest[1].split(',').map((n) => n.trim()).filter(Boolean);
  }
  let data: unknown;
  try {
    data = parseYamlText(file === '-' ? readStdin() : readFileSync(file, 'utf-8'), file === '-' ? 'stdin' : file);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return { code: 1, out: JSON.stringify({ ok: false, errors: [{ scope: 'file', message: code ? `${file} could not be read (${code})` : (err as Error).message }] }) };
  }
  try {
    const result = validateRouting(data, names);
    return { code: result.ok ? 0 : 1, out: JSON.stringify(result) };
  } catch (err) {
    // One JSON line whatever happens: the caller parses stdout
    return { code: 1, out: JSON.stringify({ ok: false, errors: [{ scope: 'file', message: (err as Error)?.message ?? String(err) }] }) };
  }
}
