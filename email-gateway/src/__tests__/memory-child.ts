/**
 * Run by imap-mail.test.ts in a child process with the heap limit of spec 3.14 (--max-old-space-size=192): reads the
 * message file it is given from a stream, as the IMAP engine does, and prints the attachment's hash and the peak
 * resident memory of the process.
 */
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readBody } from '../imap-mail.js';
import { DEFAULT_LIMITS } from '../mail-config.js';

const [file, dir] = process.argv.slice(2);
let peak = process.memoryUsage().rss;
const sample = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss); }, 5);
const body = await readBody(fs.createReadStream(file), dir, DEFAULT_LIMITS);
const hash = createHash('sha256');
for await (const chunk of fs.createReadStream(body.attachments[0].stagedPath!)) hash.update(chunk);
clearInterval(sample);
peak = Math.max(peak, process.memoryUsage().rss);
console.log(JSON.stringify({ got: hash.digest('hex'), size: body.attachments[0].size, peakRss: peak }));
