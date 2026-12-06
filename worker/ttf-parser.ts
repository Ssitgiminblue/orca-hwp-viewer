import { open } from 'node:fs/promises';

export interface ParsedFontMetadata {
  family: string;
  aliases: string[];
  weight: number;
  italic: boolean;
  sizeBytes: number;
}

const VALID_SFNT_TAGS = new Set([0x00010000, 0x4f54544f, 0x74727565]);
const TTC_TAG = 0x74746366;
const MAX_NAME_TABLE_READ = 256 * 1024;

function decodeUtf16Be(slice: Buffer): string {
  const usable = slice.length - (slice.length % 2);
  if (usable <= 0) return '';
  const swapped = Buffer.allocUnsafe(usable);
  for (let i = 0; i < usable; i += 2) {
    swapped[i] = slice[i + 1];
    swapped[i + 1] = slice[i];
  }
  return swapped.toString('utf16le').replace(/\0/g, '').trim();
}

/** Resolve localized family names and style from the bounded name-table slice. */
function parseNameTable(nameBuf: Buffer) {
  const count = nameBuf.readUInt16BE(2);
  const stringOffset = nameBuf.readUInt16BE(4);

  let koFamily: string | null = null;
  let enFamily: string | null = null;
  let koTypoFamily: string | null = null;
  let enTypoFamily: string | null = null;
  let subfamily = 'Regular';
  const aliases = new Set<string>();

  for (let i = 0; i < count; i++) {
    const rec = 6 + i * 12;
    if (rec + 12 > nameBuf.length) {
      break;
    }
    const platformId = nameBuf.readUInt16BE(rec);
    const encodingId = nameBuf.readUInt16BE(rec + 2);
    const langId = nameBuf.readUInt16BE(rec + 4);
    const nameId = nameBuf.readUInt16BE(rec + 6);
    const strLen = nameBuf.readUInt16BE(rec + 8);
    const strOff = stringOffset + nameBuf.readUInt16BE(rec + 10);

    if (strLen <= 0 || strOff + strLen > nameBuf.length) {
      continue;
    }
    if (nameId !== 1 && nameId !== 2 && nameId !== 16) {
      continue;
    }

    const slice = nameBuf.subarray(strOff, strOff + strLen);
    let decoded = '';
    if (platformId === 3 || platformId === 0) {
      decoded = decodeUtf16Be(slice);
    } else if (platformId === 1 && encodingId === 0) {
      decoded = slice.toString('latin1').replace(/\0/g, '').trim();
    }
    if (!decoded) {
      continue;
    }

    if (nameId === 1) {
      aliases.add(decoded);
      if (platformId === 3 && langId === 0x0412) {
        koFamily = decoded;
      } else if (
        (platformId === 3 && langId === 0x0409) ||
        (!enFamily && platformId === 1 && langId === 0)
      ) {
        enFamily = decoded;
      }
    } else if (nameId === 16) {
      aliases.add(decoded);
      if (platformId === 3 && langId === 0x0412) {
        koTypoFamily = decoded;
      } else if (platformId === 3 && langId === 0x0409) {
        enTypoFamily = decoded;
      }
    } else if (nameId === 2 && platformId === 3 && langId === 0x0409) {
      subfamily = decoded;
    }
  }

  const family = koTypoFamily || koFamily || enTypoFamily || enFamily || Array.from(aliases)[0];
  return family ? { family, aliases: Array.from(aliases), subfamily } : null;
}

export async function parseFontMetadataFromFile(
  filePath: string
): Promise<ParsedFontMetadata | null> {
  let fh;
  try {
    fh = await open(filePath, 'r');
    const stats = await fh.stat();
    if (!stats.isFile() || stats.size < 32) {
      return null;
    }

    const head = Buffer.allocUnsafe(16);
    const headRead = await fh.read(head, 0, 16, 0);
    if (headRead.bytesRead < 12) {
      return null;
    }

    let sfntOffset = 0;
    const magic = head.readUInt32BE(0);
    if (magic === TTC_TAG) {
      if (headRead.bytesRead < 16 || head.readUInt32BE(8) < 1) {
        return null;
      }
      sfntOffset = head.readUInt32BE(12);
    } else if (!VALID_SFNT_TAGS.has(magic)) {
      return null;
    }

    const sfntHead = Buffer.allocUnsafe(12);
    const sfntRead = await fh.read(sfntHead, 0, 12, sfntOffset);
    if (sfntRead.bytesRead < 12) {
      return null;
    }
    const sfntVersion = sfntHead.readUInt32BE(0);
    if (!VALID_SFNT_TAGS.has(sfntVersion)) {
      return null;
    }

    const numTables = sfntHead.readUInt16BE(4);
    if (numTables === 0 || numTables > 128) {
      return null;
    }

    const dirSize = numTables * 16;
    const dirBuf = Buffer.allocUnsafe(dirSize);
    const dirRead = await fh.read(dirBuf, 0, dirSize, sfntOffset + 12);
    if (dirRead.bytesRead < dirSize) {
      return null;
    }

    let nameOffset = -1;
    let nameLength = 0;
    let os2Offset = -1;
    let os2Length = 0;

    for (let i = 0; i < numTables; i++) {
      const rec = i * 16;
      const tag = dirBuf.toString('ascii', rec, rec + 4);
      const offset = dirBuf.readUInt32BE(rec + 8);
      const length = dirBuf.readUInt32BE(rec + 12);
      if (offset + length > stats.size) continue;
      if (tag === 'name') {
        nameOffset = offset;
        nameLength = length;
      } else if (tag === 'OS/2') {
        os2Offset = offset;
        os2Length = length;
      }
    }

    if (nameOffset < 0 || nameLength < 6) {
      return null;
    }

    const nameReadLen = Math.min(nameLength, MAX_NAME_TABLE_READ);
    const nameBuf = Buffer.allocUnsafe(nameReadLen);
    const nameRes = await fh.read(nameBuf, 0, nameReadLen, nameOffset);
    if (nameRes.bytesRead < 6) {
      return null;
    }

    const names = parseNameTable(nameBuf.subarray(0, nameRes.bytesRead));
    if (!names) return null;
    const { family, aliases, subfamily } = names;

    let weight = /bold/i.test(subfamily) ? 700 : 400;
    let italic = /italic|oblique/i.test(subfamily);

    if (os2Offset > 0 && os2Length >= 64) {
      const os2Buf = Buffer.allocUnsafe(64);
      const os2Res = await fh.read(os2Buf, 0, 64, os2Offset);
      if (os2Res.bytesRead >= 64) {
        const w = os2Buf.readUInt16BE(4);
        if (w >= 100 && w <= 950) {
          weight = w;
        }
        const fsSelection = os2Buf.readUInt16BE(62);
        if ((fsSelection & 1) !== 0) {
          italic = true;
        }
      }
    }

    return {
      family,
      aliases,
      weight,
      italic,
      sizeBytes: stats.size
    };
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}
