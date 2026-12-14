/**
 * The type of an inbound attachment, read from the file's own leading (and, for ZIP, trailing) bytes, never
 * only from the name or the MIME type the sender declared (spec 3.12). Shared by the Mandrill and IMAP paths.
 *
 * An attachment goes to quarantine/ when:
 *  - its content is an executable, a script, an installer, a disk image, an archive, or an Office file that can
 *    carry macros (legacy OLE2 files are not opened, so every one of them counts);
 *  - its name has an extension that runs or unpacks on a common desktop, whatever the content;
 *  - the declared type says so (application/x-msdownload, ...);
 *  - the content does not match the declared type or the name's extension (a PNG named invoice.pdf).
 * Content with no known signature (plain text, CSV, ...) keeps its declared type.
 */

import fs from 'fs';

/** Bytes read from the start of a file: enough for an ISO 9660 volume descriptor at 0x9001 */
export const HEAD_BYTES = 40 * 1024;
/** Bytes read from the end: the ZIP central directory of an ordinary document fits */
export const TAIL_BYTES = 256 * 1024;

interface Kind {
  type: string;
  /** Other MIME types a sender may declare for it */
  mimes?: string[];
  exts: string[];
  /** Why it goes to quarantine whatever the trust class */
  danger?: string;
}

const K = {
  pdf: { type: 'application/pdf', mimes: ['application/x-pdf'], exts: ['pdf'] },
  png: { type: 'image/png', exts: ['png'] },
  jpeg: { type: 'image/jpeg', mimes: ['image/jpg', 'image/pjpeg'], exts: ['jpg', 'jpeg', 'jpe', 'jfif'] },
  gif: { type: 'image/gif', exts: ['gif'] },
  webp: { type: 'image/webp', exts: ['webp'] },
  tiff: { type: 'image/tiff', exts: ['tif', 'tiff'] },
  rtf: { type: 'application/rtf', mimes: ['text/rtf'], exts: ['rtf'] },
  mp3: { type: 'audio/mpeg', mimes: ['audio/mp3'], exts: ['mp3'] },
  wav: { type: 'audio/wav', mimes: ['audio/x-wav', 'audio/wave'], exts: ['wav'] },
  ogg: { type: 'audio/ogg', mimes: ['video/ogg', 'application/ogg'], exts: ['ogg', 'oga', 'ogv', 'opus'] },
  heic: { type: 'image/heic', mimes: ['image/heif', 'image/heic-sequence', 'image/heif-sequence'], exts: ['heic', 'heif'] },
  avif: { type: 'image/avif', exts: ['avif'] },
  mp4: { type: 'video/mp4', mimes: ['audio/mp4', 'video/quicktime', 'audio/x-m4a', 'audio/m4a'], exts: ['mp4', 'm4a', 'm4v', 'mov'] },
  docx: { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', exts: ['docx', 'dotx'] },
  xlsx: { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', exts: ['xlsx', 'xltx'] },
  pptx: { type: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', exts: ['pptx', 'potx', 'ppsx'] },
  odf: { type: 'application/vnd.oasis.opendocument.text', mimes: ['application/vnd.oasis.opendocument.spreadsheet', 'application/vnd.oasis.opendocument.presentation',
    'application/vnd.oasis.opendocument.graphics'], exts: ['odt', 'ods', 'odp', 'odg'] },
  officeMacro: { type: 'application/vnd.ms-office.macroenabled', exts: [], danger: 'an Office file with macros' },
  ole: { type: 'application/x-ole-storage', mimes: ['application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint', 'application/x-msi'],
    exts: ['doc', 'xls', 'ppt', 'dot', 'xlt', 'pps', 'msi', 'msg'], danger: 'a legacy Office file or installer (may carry macros)' },
  zip: { type: 'application/zip', exts: ['zip'], danger: 'an archive' },
  rar: { type: 'application/vnd.rar', exts: ['rar'], danger: 'an archive' },
  sevenZip: { type: 'application/x-7z-compressed', exts: ['7z'], danger: 'an archive' },
  gzip: { type: 'application/gzip', exts: ['gz', 'tgz'], danger: 'an archive' },
  bzip2: { type: 'application/x-bzip2', exts: ['bz2'], danger: 'an archive' },
  xz: { type: 'application/x-xz', exts: ['xz'], danger: 'an archive' },
  zstd: { type: 'application/zstd', exts: ['zst'], danger: 'an archive' },
  tar: { type: 'application/x-tar', exts: ['tar'], danger: 'an archive' },
  cab: { type: 'application/vnd.ms-cab-compressed', exts: ['cab'], danger: 'an archive' },
  exe: { type: 'application/x-msdownload', exts: ['exe', 'dll', 'scr', 'sys', 'com'], danger: 'an executable' },
  elf: { type: 'application/x-executable', exts: [], danger: 'an executable' },
  macho: { type: 'application/x-mach-binary', exts: [], danger: 'an executable' },
  script: { type: 'text/x-script', exts: [], danger: 'a script' },
  iso: { type: 'application/x-iso9660-image', exts: ['iso'], danger: 'a disk image' },
  dmg: { type: 'application/x-apple-diskimage', exts: ['dmg'], danger: 'a disk image' },
  vhd: { type: 'application/x-vhd', exts: ['vhd', 'vhdx'], danger: 'a disk image' },
} satisfies Record<string, Kind>;

/** Extensions that run, install, mount or unpack on a common desktop: quarantine whatever the content */
const DANGEROUS_EXT = new Set([
  'exe', 'dll', 'scr', 'com', 'pif', 'cpl', 'sys', 'msi', 'msp', 'mst', 'appx', 'msix', 'bat', 'cmd', 'ps1', 'psm1', 'psd1', 'vbs', 'vbe',
  'js', 'jse', 'mjs', 'wsf', 'wsh', 'hta', 'lnk', 'url', 'reg', 'inf', 'scf', 'chm', 'jar', 'apk', 'app', 'pkg', 'deb', 'rpm', 'sh', 'bash',
  'zsh', 'command', 'py', 'pl', 'rb', 'php', 'iso', 'img', 'dmg', 'vhd', 'vhdx', 'zip', 'rar', '7z', 'gz', 'tgz', 'bz2', 'xz', 'zst', 'tar',
  'cab', 'arj', 'lzh', 'ace', 'lz', 'lzma', 'z', 'cpio', 'xar', 'html', 'htm', 'xhtml', 'svg', 'svgz', 'mht', 'mhtml', 'vb', 'wsc', 'msc',
  'jnlp', 'appimage', 'scpt', 'so', 'dylib', 'docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'pptm', 'potm', 'ppam', 'ppsm', 'sldm', 'xll', 'iqy', 'slk', 'one',
]);

/** Declared types that mean "runs or unpacks" */
const DANGEROUS_MIME = /^(application\/(x-(msdownload|msdos-program|ms-installer|executable|sh|bat|csh|python|perl|shellscript|elf|mach-binary|dosexec|7z-compressed|rar-compressed|tar|gzip|bzip2|xz|iso9660-image|apple-diskimage|java-archive)|vnd\.microsoft\.portable-executable|java-archive|vnd\.ms-.*macroenabled.*|hta|zip|gzip|x-zip-compressed|vnd\.rar|javascript|ecmascript|xhtml\+xml|x-ms-application|x-java-jnlp-file)|text\/(javascript|x-shellscript|x-python|x-perl|vbscript|x-sh|html)|image\/svg\+xml)$/;

/** What a sender writes when it does not know: says nothing, so it cannot mismatch */
const GENERIC_MIME = new Set(['', 'application/octet-stream', 'binary/octet-stream', 'application/x-download', 'application/force-download', 'application/unknown', 'application/binary']);

const ALL_KNOWN_EXT = new Map<string, Kind>();
for (const k of Object.values(K) as Kind[]) for (const e of k.exts) ALL_KNOWN_EXT.set(e, k);

const at = (b: Buffer, off: number, sig: number[] | string) => {
  const bytes = typeof sig === 'string' ? Buffer.from(sig, 'latin1') : Buffer.from(sig);
  return b.length >= off + bytes.length && b.subarray(off, off + bytes.length).equals(bytes);
};

/**
 * Entry names from a ZIP central directory found in `tail` (the last bytes of a file of `size` bytes).
 * null when the directory is not all inside `tail` or is malformed: the caller treats that as an archive.
 */
export function zipEntries(tail: Buffer, size: number): string[] | null {
  const base = size - tail.length;
  // End of central directory: 22 bytes plus a comment of at most 65535
  for (let i = tail.length - 22; i >= 0 && i >= tail.length - 22 - 65535; i--) {
    if (tail.readUInt32LE(i) !== 0x06054b50) continue;
    const count = tail.readUInt16LE(i + 10);
    const cdSize = tail.readUInt32LE(i + 12);
    const cdOff = tail.readUInt32LE(i + 16) - base;
    // The end record and its comment must close the file, the directory must sit right before it, and no other end
    // record may hide in the window: a fake directory in the comment would otherwise list a clean file over the real one
    if (i + 22 + tail.readUInt16LE(i + 20) !== tail.length || cdOff < 0 || cdOff + cdSize !== i) return null;
    if (tail.subarray(Math.max(0, i - 22 - 65535), i).includes(Buffer.from([0x50, 0x4b, 0x05, 0x06]))) return null;
    const names: string[] = [];
    let p = cdOff;
    for (let n = 0; n < count; n++) {
      if (p + 46 > i || tail.readUInt32LE(p) !== 0x02014b50) return null;
      const nameLen = tail.readUInt16LE(p + 28);
      const extra = tail.readUInt16LE(p + 30);
      const comment = tail.readUInt16LE(p + 32);
      names.push(tail.subarray(p + 46, p + 46 + nameLen).toString('utf8'));
      p += 46 + nameLen + extra + comment;
    }
    return names;
  }
  return null;
}

function zipKind(tail: Buffer, size: number): Kind {
  const names = zipEntries(tail, size);
  if (!names) return K.zip;
  const lower = names.map((n) => n.toLowerCase());
  if (lower.some((n) => /(^|\/)vbaproject\.bin$|(^|\/)activex\/|^xl\/macrosheets\/|(^|\/)(basic|scripts)\//.test(n))) return K.officeMacro;
  // Anything inside that would run or unpack makes the whole file an archive
  if (lower.some((n) => DANGEROUS_EXT.has(n.slice(n.lastIndexOf('.') + 1)))) return K.zip;
  if (lower.includes('[content_types].xml')) {
    if (lower.includes('word/document.xml')) return K.docx;
    if (lower.includes('xl/workbook.xml')) return K.xlsx;
    if (lower.includes('ppt/presentation.xml')) return K.pptx;
  }
  if (lower[0] === 'mimetype' && lower.includes('content.xml')) return K.odf;
  return K.zip;
}

/** The kind of content these bytes are, or null when no signature is known (text, CSV, ...). */
export function sniff(head: Buffer, tail: Buffer, size: number): Kind | null {
  if (at(head, 0, '%PDF-')) return K.pdf;
  if (at(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return K.png;
  if (at(head, 0, [0xff, 0xd8, 0xff])) return K.jpeg;
  if (at(head, 0, 'GIF87a') || at(head, 0, 'GIF89a')) return K.gif;
  if (at(head, 0, 'RIFF') && at(head, 8, 'WEBP')) return K.webp;
  if (at(head, 0, 'RIFF') && at(head, 8, 'WAVE')) return K.wav;
  if (at(head, 0, [0x49, 0x49, 0x2a, 0x00]) || at(head, 0, [0x4d, 0x4d, 0x00, 0x2a])) return K.tiff;
  if (at(head, 0, '{\\rtf')) return K.rtf;
  if (at(head, 0, 'ID3')) return K.mp3;
  if (at(head, 0, 'OggS')) return K.ogg;
  if (at(head, 4, 'ftyp')) {
    const brand = head.subarray(8, 12).toString('latin1');
    return ['heic', 'heix', 'heim', 'heis', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand) ? K.heic : brand === 'avif' || brand === 'avis' ? K.avif : K.mp4;
  }
  if (at(head, 0, 'PK\x03\x04') || at(head, 0, 'PK\x05\x06') || at(head, 0, 'PK\x07\x08')) return zipKind(tail, size);
  if (at(head, 0, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return K.ole;
  if (at(head, 0, 'MZ')) return K.exe;
  if (at(head, 0, [0x7f, 0x45, 0x4c, 0x46])) return K.elf;
  for (const m of [[0xfe, 0xed, 0xfa, 0xce], [0xfe, 0xed, 0xfa, 0xcf], [0xce, 0xfa, 0xed, 0xfe], [0xcf, 0xfa, 0xed, 0xfe], [0xca, 0xfe, 0xba, 0xbe]]) {
    if (at(head, 0, m)) return K.macho;
  }
  if (at(head, 0, '#!')) return K.script;
  if (at(head, 0, 'Rar!\x1a\x07')) return K.rar;
  if (at(head, 0, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return K.sevenZip;
  if (at(head, 0, [0x1f, 0x8b])) return K.gzip;
  if (at(head, 0, 'BZh')) return K.bzip2;
  if (at(head, 0, [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00])) return K.xz;
  if (at(head, 0, [0x28, 0xb5, 0x2f, 0xfd])) return K.zstd;
  if (at(head, 0, 'MSCF')) return K.cab;
  if (at(head, 257, 'ustar')) return K.tar;
  if (at(head, 0x8001, 'CD001') || at(head, 0x8801, 'CD001') || at(head, 0x9001, 'CD001')) return K.iso;
  if (at(head, 0, 'conectix') || at(head, 0, 'vhdxfile') || (tail.length >= 512 && at(tail, tail.length - 512, 'conectix'))) return K.vhd;
  if (tail.length >= 512 && at(tail, tail.length - 512, 'koly')) return K.dmg;
  return null;
}

export interface AttachmentVerdict {
  /** The type the gateway gives the file: the sniffed one, else the declared one */
  type: string;
  /** Why it goes to quarantine/, or null */
  quarantine: string | null;
}

const extOf = (name: string) => {
  const base = name.trim().toLowerCase().replace(/[.\s]+$/, '');
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1) : '';
};

/** Decide the type and whether the file goes to quarantine (pure). */
export function classifyAttachment(head: Buffer, tail: Buffer, size: number, name: string, declared: string): AttachmentVerdict {
  const kind = sniff(head, tail, size);
  // The declared type is the sender's text: only type characters, so a reason never carries anything else
  const mime = declared.toLowerCase().split(';')[0].trim().replace(/[^a-z0-9.+\/-]/g, '').slice(0, 100);
  const ext = extOf(name);
  const type = kind?.type ?? (mime || 'application/octet-stream');
  if (kind?.danger) return { type, quarantine: `content is ${kind.danger}` };
  if (DANGEROUS_EXT.has(ext)) return { type, quarantine: `the name ends in .${ext}` };
  if (DANGEROUS_MIME.test(mime)) return { type, quarantine: `the declared type is ${mime}` };
  if (kind) {
    if (!GENERIC_MIME.has(mime) && mime !== kind.type && !kind.mimes?.includes(mime)) {
      return { type, quarantine: `content is ${kind.type}, declared ${mime}` };
    }
    if (ext && ALL_KNOWN_EXT.has(ext) && !kind.exts.includes(ext)) return { type, quarantine: `content is ${kind.type}, named .${ext}` };
    return { type, quarantine: null };
  }
  // No signature: a declared type or extension that always has one is a lie (a script named report.pdf)
  const promised = (Object.values(K) as Kind[]).find((k) => k.type === mime || k.mimes?.includes(mime)) ?? (ext ? ALL_KNOWN_EXT.get(ext) : undefined);
  if (promised) return { type, quarantine: `content does not match ${promised.type}` };
  return { type, quarantine: null };
}

/** Read the head and tail of a file on disk (IMAP staging) or of a buffer (Mandrill), then classify. */
export async function inspectAttachment(att: { name: string; type: string; content?: Buffer; stagedPath?: string }): Promise<AttachmentVerdict> {
  if (att.content || !att.stagedPath) {
    const b = att.content ?? Buffer.alloc(0);
    return classifyAttachment(b.subarray(0, HEAD_BYTES), b.subarray(Math.max(0, b.length - TAIL_BYTES)), b.length, att.name, att.type);
  }
  const fh = await fs.promises.open(att.stagedPath, 'r');
  try {
    const { size } = await fh.stat();
    const head = Buffer.alloc(Math.min(size, HEAD_BYTES));
    await fh.read(head, 0, head.length, 0);
    const tail = Buffer.alloc(Math.min(size, TAIL_BYTES));
    await fh.read(tail, 0, tail.length, size - tail.length);
    return classifyAttachment(head, tail, size, att.name, att.type);
  } finally {
    await fh.close();
  }
}
