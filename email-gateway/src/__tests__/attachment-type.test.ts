import { describe, it } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { classifyAttachment, inspectAttachment, zipEntries } from '../attachment-type.js';
import { tmpDir } from './helpers.js';

/** A ZIP with stored (uncompressed) entries and a central directory, as a real one has. */
function zip(entries: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, text] of Object.entries(entries)) {
    const n = Buffer.from(name);
    const data = Buffer.from(text);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(n.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(n.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, n, data);
    central.push(ch, n);
    offset += 30 + n.length + data.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const verdict = (content: Buffer, name: string, declared = 'application/octet-stream') => classifyAttachment(content, content, content.length, name, declared);
const DOCX = { '[Content_Types].xml': '<Types/>', 'word/document.xml': '<w:document/>' };

describe('attachment type from the content, not the name', () => {
  it('ordinary documents and pictures stay in the inbox, typed by their bytes', () => {
    const ok: Array<[Buffer, string, string, string]> = [
      [Buffer.from('%PDF-1.7\n'), 'a.pdf', 'application/pdf', 'application/pdf'],
      [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), 'a.png', 'image/png', 'image/png'],
      [Buffer.from([0xff, 0xd8, 0xff, 0xe0]), 'photo.JPG', 'image/jpg', 'image/jpeg'],
      [Buffer.from('\0\0\0\x18ftypheic\0\0\0\0'), 'IMG_1.HEIC', 'image/heic', 'image/heic'],
      [zip(DOCX), 'letter.docx', 'application/octet-stream', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
      [Buffer.from('name,amount\nacme,10\n'), 'list.csv', 'text/csv', 'text/csv'],
      [Buffer.from('hello'), 'note', '', 'application/octet-stream'],
    ];
    for (const [bytes, name, declared, type] of ok) assert.deepStrictEqual(verdict(bytes, name, declared), { type, quarantine: null }, name);
  });

  it('executables, scripts, archives, disk images and macro Office files go to quarantine whatever they are called', () => {
    const iso = Buffer.alloc(0x8006); iso.write('CD001', 0x8001, 'latin1');
    const bad: Array<[Buffer, string, RegExp]> = [
      [Buffer.from('MZ\x90\0'), 'invoice.pdf', /executable/],
      [Buffer.from('\x7fELF\x02'), 'photo.jpg', /executable/],
      [Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 7]), 'readme.txt', /executable/],
      [Buffer.from('#!/bin/sh\nrm -rf ~\n'), 'notes.txt', /script/],
      [zip({ 'a.txt': 'x' }), 'photos.dat', /archive/],
      [zip({ ...DOCX, 'payload.exe': 'MZ' }), 'letter.docx', /archive/],
      [zip({ ...DOCX, 'word/vbaProject.bin': 'x' }), 'letter.docx', /macros/],
      [zip({ '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<w/>', 'xl/macrosheets/sheet1.xml': '<m/>' }), 'book.xlsx', /macros/],
      [Buffer.from('<html><script>location="x"</script>'), 'scan.html', /dangerous|runs|html/],
      [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'logo.svg', /dangerous|runs|svg/],
      [Buffer.from('Rar!\x1a\x07\0'), 'a.pdf', /archive/],
      [Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), 'a', /archive/],
      [Buffer.from([0x1f, 0x8b, 8]), 'log.txt', /archive/],
      [iso, 'disk.bin', /disk image/],
      [Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), 'old.doc', /legacy Office/],
    ];
    for (const [bytes, name, why] of bad) assert.match(verdict(bytes, name).quarantine ?? 'none', why, name);
  });

  it('a dangerous name or declared type goes to quarantine even when the content has no signature', () => {
    assert.match(verdict(Buffer.from('echo hi'), 'run.bat').quarantine!, /\.bat/);
    assert.match(verdict(Buffer.from('x'), 'report.pdf.js', 'text/plain').quarantine!, /\.js/);
    assert.match(verdict(Buffer.from('x'), 'Setup.EXE. ', 'text/plain').quarantine!, /\.exe/);
    assert.match(verdict(Buffer.from('x'), 'file', 'application/x-msdownload').quarantine!, /declared type/);
    assert.match(verdict(Buffer.from('x'), 'budget.xlsm', 'text/plain').quarantine!, /\.xlsm/);
  });

  it('content that does not match its declared type or name goes to quarantine', () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    assert.match(verdict(png, 'scan.pdf', 'application/octet-stream').quarantine!, /content is image\/png, named \.pdf/);
    assert.match(verdict(png, 'scan.png', 'application/pdf').quarantine!, /content is image\/png, declared application\/pdf/);
    assert.match(verdict(Buffer.from('plain text'), 'report.pdf', 'application/pdf').quarantine!, /does not match application\/pdf/);
    assert.match(verdict(Buffer.from('plain text'), 'report', 'image/jpeg').quarantine!, /does not match image\/jpeg/);
  });

  it('the declared type in a reason keeps type characters only (it is the sender\'s text)', () => {
    const v = verdict(Buffer.from('%PDF-'), 'a.pdf', 'image/png"\r\nX-Evil: 1');
    assert.match(v.quarantine!, /declared image\/pngx-evil1$/);
  });

  it('a ZIP whose directory is not in the bytes read is an archive (never guessed as a document)', () => {
    const z = zip(DOCX);
    assert.deepStrictEqual(zipEntries(z, z.length), ['[Content_Types].xml', 'word/document.xml']);
    assert.strictEqual(zipEntries(z.subarray(z.length - 10), z.length), null);
    assert.match(classifyAttachment(z, z.subarray(z.length - 10), z.length, 'letter.docx', '').quarantine!, /archive/);
  });

  it('ordinary Office parts named .bin (printer settings, embedded objects) are not macros', () => {
    const xlsx = { '[Content_Types].xml': '<Types/>', 'xl/workbook.xml': '<w/>', 'xl/printerSettings/printerSettings1.bin': 'x' };
    assert.strictEqual(verdict(zip(xlsx), 'book.xlsx').quarantine, null);
    assert.strictEqual(verdict(zip({ ...DOCX, 'word/embeddings/oleObject1.bin': 'x' }), 'letter.docx').quarantine, null);
  });

  it('a second, fake ZIP directory hidden in the comment never makes the file look clean', () => {
    const real = zip({ ...DOCX, 'evil.exe': 'MZ' });
    const fake = zip(DOCX).subarray(-(22 + 46 * 2 + '[Content_Types].xml'.length + 'word/document.xml'.length));
    // The fake directory and end record ride in the real end record's comment, which reaches the end of the file
    const withComment = Buffer.concat([real, fake]);
    withComment.writeUInt16LE(fake.length, real.length - 2);
    withComment.writeUInt32LE(real.length, withComment.length - 22 + 16); // the fake end record points at the fake directory
    assert.notStrictEqual(verdict(withComment, 'letter.docx').quarantine, null);
    // A comment that does not reach the end of the file is not a ZIP end record
    const short = Buffer.from(real); short.writeUInt16LE(5, short.length - 2);
    assert.strictEqual(zipEntries(short, short.length), null);
  });

  it('a staged file (IMAP) is read from disk, its tail too', async () => {
    const dir = tmpDir();
    const f = path.join(dir, 'f');
    fs.writeFileSync(f, Buffer.concat([zip({ ...DOCX, 'pad.xml': 'p'.repeat(300_000) })]));
    assert.strictEqual((await inspectAttachment({ name: 'a.docx', type: '', stagedPath: f })).quarantine, null);
    fs.writeFileSync(f, zip({ ...DOCX, 'word/vbaProject.bin': 'x', 'pad.xml': 'p'.repeat(300_000) }));
    assert.match((await inspectAttachment({ name: 'a.docx', type: '', stagedPath: f })).quarantine!, /macros/);
  });
});
