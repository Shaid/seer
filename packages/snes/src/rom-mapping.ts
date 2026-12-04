/**
 * SNES cartridge address mapping: 24-bit CPU address <-> ROM file offset for
 * the three common memory maps — LoROM, HiROM and ExHiROM. Pure, no
 * `node:fs`, browser-safe.
 *
 * Source: fullsnes.txt "SNES Cartridge ROM/RAM mapping" and "Cartridge
 * Header" (map-mode byte at `$xx:FFD5`). Generalised from ceres's Trials of
 * Mana (ExHiROM, 6 MB) mapper, whose ExHiROM table was confirmed against the
 * real image: its live header at CPU `$00:FFC0` is file `0x40FFC0`, the one
 * at `$80:FFC0` is file `0x00FFC0`, and long calls into `$47:0000` land on
 * real code only under ExHiROM.
 *
 * | Map     | CPU window                     | file offset                                   |
 * |---------|--------------------------------|-----------------------------------------------|
 * | LoROM   | `$00-$7D,$80-$FF:8000-FFFF`    | `(bank & 0x7F) << 15 \| (off & 0x7FFF)`       |
 * | HiROM   | `$C0-$FF:0000-FFFF`            | `(bank - 0xC0) << 16 \| off`                  |
 * |         | `$40-$7D:0000-FFFF`            | `(bank - 0x40) << 16 \| off` (same 4 MB)      |
 * |         | `$00-$3F,$80-$BF:8000-FFFF`    | `(bank & 0x3F) << 16 \| off` (upper halves)   |
 * | ExHiROM | `$C0-$FF:0000-FFFF`            | `(bank - 0xC0) << 16 \| off`  (first 4 MB)    |
 * |         | `$80-$BF:8000-FFFF`            | `(bank - 0x80) << 16 \| off`  (upper halves)  |
 * |         | `$40-$7D:0000-FFFF`            | `0x400000 + ((bank - 0x40) << 16 \| off)`     |
 * |         | `$00-$3F:8000-FFFF`            | `0x400000 + (bank << 16 \| off)` (upper halves)|
 *
 * The HiROM/ExHiROM difference is only in `$00-$7D`: HiROM folds those banks
 * onto the same first 4 MB as `$C0-$FF`, ExHiROM points them at the second
 * window. That is why an ExHiROM dump carries two internal headers.
 *
 * Conventions shared by every function here:
 * - CPU-to-file functions return `null` (never throw) for anything that is
 *   not ROM: WRAM (`$7E/$7F`), the system area (`$00-$3F/$80-$BF:0000-7FFF`),
 *   and any offset at or past `romSize`. Real hardware mirrors a ROM smaller
 *   than its window; these functions do not — a past-the-end address is
 *   reported, not wrapped, so a wrong pointer is visible.
 * - LoROM lower halves (`$40-$7D,$C0-$FF:0000-7FFF`) are cartridge-specific
 *   (ROM mirror on some boards, SRAM at `$70-$7D` on most) and return `null`.
 * - File-to-CPU functions return the canonical address (listed per function)
 *   and throw `RangeError` for an offset the map cannot reach.
 */

export type SnesMapMode = 'lorom' | 'hirom' | 'exhirom';

/** Largest image each map can address (used as the default `romSize`). */
export const SNES_MAP_MAX_ROM_SIZE: Readonly<Record<SnesMapMode, number>> = {
  lorom: 0x400000,
  hirom: 0x400000,
  exhirom: 0x800000,
};

const isWramBank = (bank: number): boolean => bank === 0x7e || bank === 0x7f;

/** LoROM: 24-bit CPU address -> file offset, or `null` if it is not ROM. */
export function loRomToFileOffset(
  cpu: number,
  romSize: number = SNES_MAP_MAX_ROM_SIZE.lorom,
): number | null {
  const bank = (cpu >>> 16) & 0xff;
  const off = cpu & 0xffff;
  if (off < 0x8000 || isWramBank(bank)) return null;
  const file = ((bank & 0x7f) << 15) | (off & 0x7fff);
  return file < romSize ? file : null;
}

/** HiROM: 24-bit CPU address -> file offset, or `null` if it is not ROM. */
export function hiRomToFileOffset(
  cpu: number,
  romSize: number = SNES_MAP_MAX_ROM_SIZE.hirom,
): number | null {
  const bank = (cpu >>> 16) & 0xff;
  const off = cpu & 0xffff;
  if (isWramBank(bank)) return null;
  if ((bank & 0x40) === 0 && off < 0x8000) return null; // $00-$3F / $80-$BF system area
  const file = ((bank & 0x3f) << 16) | off;
  return file < romSize ? file : null;
}

/** ExHiROM: 24-bit CPU address -> file offset, or `null` if it is not ROM. */
export function exHiRomToFileOffset(
  cpu: number,
  romSize: number = SNES_MAP_MAX_ROM_SIZE.exhirom,
): number | null {
  const bank = (cpu >>> 16) & 0xff;
  const off = cpu & 0xffff;
  if (isWramBank(bank)) return null;
  if ((bank & 0x40) === 0 && off < 0x8000) return null;
  const file = ((bank & 0x80) === 0 ? 0x400000 : 0) | ((bank & 0x3f) << 16) | off;
  return file < romSize ? file : null;
}

/** Dispatch on `mode`: CPU address -> file offset, or `null` if it is not ROM. */
export function cpuToFileOffset(mode: SnesMapMode, cpu: number, romSize?: number): number | null {
  switch (mode) {
    case 'lorom':
      return loRomToFileOffset(cpu, romSize);
    case 'hirom':
      return hiRomToFileOffset(cpu, romSize);
    case 'exhirom':
      return exHiRomToFileOffset(cpu, romSize);
  }
}

/**
 * Every CPU address that maps to file offset `file` under `mode`, canonical
 * address first. Useful for searching a ROM for 16- or 24-bit pointers to a
 * known file offset (a `$xx:8000+` pointer may use any of the mirrors).
 * Returns `[]` for an offset the map cannot reach.
 *
 * - LoROM: `$80-$FF:8000-FFFF` (canonical), then `$00-$7D:8000-FFFF`.
 * - HiROM: `$C0-$FF` (canonical), `$40-$7D`, then for `off >= 0x8000` the
 *   `$80-$BF` and `$00-$3F` mirrors.
 * - ExHiROM: first 4 MB `$C0-$FF` (canonical), then `$80-$BF` for
 *   `off >= 0x8000`; second window `$40-$7D` (canonical), then `$00-$3F` for
 *   `off >= 0x8000` (the only route to `$7E/$7F`'s upper halves).
 */
export function fileOffsetToCpuMirrors(mode: SnesMapMode, file: number): number[] {
  const out: number[] = [];
  if (!Number.isInteger(file) || file < 0 || file >= SNES_MAP_MAX_ROM_SIZE[mode]) return out;
  if (mode === 'lorom') {
    const bank = file >>> 15;
    const off = 0x8000 | (file & 0x7fff);
    out.push(((0x80 | bank) << 16) | off);
    if (!isWramBank(bank)) out.push((bank << 16) | off);
    return out;
  }
  const off = file & 0xffff;
  if (mode === 'hirom') {
    const bank = file >>> 16; // 0x00-0x3F
    out.push(((0xc0 | bank) << 16) | off);
    if (!isWramBank(0x40 | bank)) out.push(((0x40 | bank) << 16) | off);
    if (off >= 0x8000) out.push(((0x80 | bank) << 16) | off, (bank << 16) | off);
    return out;
  }
  const bank = (file >>> 16) & 0x3f;
  if (file < 0x400000) {
    out.push(((0xc0 | bank) << 16) | off);
    if (off >= 0x8000) out.push(((0x80 | bank) << 16) | off);
  } else {
    if (!isWramBank(0x40 | bank)) out.push(((0x40 | bank) << 16) | off);
    if (off >= 0x8000) out.push((bank << 16) | off);
  }
  return out;
}

/** File offset -> canonical CPU address under `mode` (first entry of {@link fileOffsetToCpuMirrors}). Throws `RangeError` if unreachable. */
export function fileOffsetToCpu(mode: SnesMapMode, file: number): number {
  const m = fileOffsetToCpuMirrors(mode, file);
  if (m.length === 0)
    throw new RangeError(`file offset 0x${file.toString(16)} is not addressable under ${mode}`);
  return m[0]!;
}

/** File offset -> canonical LoROM address (`$80-$FF:8000-FFFF`). */
export const fileOffsetToLoRom = (file: number): number => fileOffsetToCpu('lorom', file);
/** File offset -> canonical HiROM address (`$C0-$FF`). */
export const fileOffsetToHiRom = (file: number): number => fileOffsetToCpu('hirom', file);
/** File offset -> canonical ExHiROM address (`$C0-$FF` for the first 4 MB, `$40-$7D` above, `$3E/$3F:8000+` for the last two upper halves). */
export const fileOffsetToExHiRom = (file: number): number => fileOffsetToCpu('exhirom', file);

/**
 * Map mode from the internal header's map-mode byte (`$xx:FFD5`), or `null`
 * for a map not handled here (SA-1 `$x3`, SDD-1/ExLoROM `$x2`, SPC7110 `$xA`).
 * Bit 4 (FastROM) is ignored. Check the header checksum before trusting it:
 * a LoROM header read through a HiROM map is just bytes.
 */
export function mapModeFromHeaderByte(mapByte: number): SnesMapMode | null {
  if ((mapByte & 0xe0) !== 0x20) return null;
  switch (mapByte & 0x0f) {
    case 0x0:
      return 'lorom';
    case 0x1:
      return 'hirom';
    case 0x5:
      return 'exhirom';
    default:
      return null;
  }
}
