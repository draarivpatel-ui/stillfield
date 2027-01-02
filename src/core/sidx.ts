// The byte reach of an ISO BMFF segment index (sidx), shared by the command line and the web page.

const u16 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const u32 = (b: Uint8Array, o: number) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0;
const u64 = (b: Uint8Array, o: number) => u32(b, o) * 2 ** 32 + u32(b, o + 4);

/** The most a sidx box can hold: its header (32 bytes at most) and 65,535 references of 12 bytes. */
export const MAX_SIDX = 32 + 65_535 * 12;

/**
 * first_offset plus the sizes of the references of a sidx box, counted from the end of the box, or
 * null when the box is odd in any way (a version above 1, fields or references that do not fit the
 * box exactly, a nonzero reserved field, no references at all). References of type media (0) and
 * nested sidx (1) both count the same way, by size: they are consecutive segments starting
 * first_offset bytes past the end of the sidx box. A number too large for exact arithmetic is capped:
 * it is past the end of any file this program can stat.
 */
export function sidxReach(b: Uint8Array, start: number, end: number): number | null {
  if (start < 0 || end < start || end > b.length) return null;
  const version = b[start];
  if (version > 1) return null;
  const wide = version === 1;
  const head = wide ? 32 : 24;
  if (end - start < head) return null;
  const firstOffset = wide ? u64(b, start + 20) : u32(b, start + 16);
  if (u16(b, start + (wide ? 28 : 20)) !== 0) return null; // reserved
  const count = u16(b, start + (wide ? 30 : 22));
  // No references, no indexed material: first_offset is the distance to the first byte of the
  // indexed material, so with none it points at nothing and the box makes no statement.
  if (!count) return null;
  if (end - start !== head + count * 12) return null; // the references must fill the box exactly
  let reach = Math.min(firstOffset, Number.MAX_SAFE_INTEGER);
  for (let i = 0; i < count; i++) {
    // reference_type is the top bit of the first reference word: 0 media, 1 nested sidx.
    reach += u32(b, start + head + i * 12) & 0x7fffffff;
    if (reach >= Number.MAX_SAFE_INTEGER) return Number.MAX_SAFE_INTEGER;
  }
  return reach;
}
