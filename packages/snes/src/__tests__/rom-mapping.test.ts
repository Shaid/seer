import { describe, it, expect } from 'vitest';
import {
  loRomToFileOffset,
  hiRomToFileOffset,
  exHiRomToFileOffset,
  cpuToFileOffset,
  fileOffsetToCpuMirrors,
  fileOffsetToCpu,
  fileOffsetToLoRom,
  fileOffsetToHiRom,
  fileOffsetToExHiRom,
  mapModeFromHeaderByte,
  SNES_MAP_MAX_ROM_SIZE,
  type SnesMapMode,
} from '../rom-mapping.js';

/**
 * Expected pairs are hand-derived from fullsnes.txt's mapping tables, not
 * produced by running the functions. The ExHiROM pairs are the ones ceres
 * confirmed on Trials of Mana's 6 MB image (two internal headers at file
 * 0x00FFC0 and 0x40FFC0).
 */

describe('LoROM', () => {
  it('maps known pairs', () => {
    expect(loRomToFileOffset(0x008000)).toBe(0x000000);
    expect(loRomToFileOffset(0x00ffc0)).toBe(0x007fc0); // LoROM header
    expect(loRomToFileOffset(0x018000)).toBe(0x008000);
    expect(loRomToFileOffset(0x808000)).toBe(0x000000);
    expect(loRomToFileOffset(0xc28123)).toBe(0x210123);
    expect(loRomToFileOffset(0xffffff)).toBe(0x3fffff);
  });
  it('rejects lower halves, WRAM and past-end', () => {
    expect(loRomToFileOffset(0x007fff)).toBeNull();
    expect(loRomToFileOffset(0x7e8000)).toBeNull();
    expect(loRomToFileOffset(0x7f8000)).toBeNull();
    expect(loRomToFileOffset(0x208000, 0x100000)).toBeNull(); // file 0x100000 in a 1 MB image
    expect(loRomToFileOffset(0x1f8000, 0x100000)).toBe(0x0f8000);
  });
});

describe('HiROM', () => {
  it('maps known pairs', () => {
    expect(hiRomToFileOffset(0xc00000)).toBe(0x000000);
    expect(hiRomToFileOffset(0xc0ffc0)).toBe(0x00ffc0); // HiROM header
    expect(hiRomToFileOffset(0x00ffc0)).toBe(0x00ffc0);
    expect(hiRomToFileOffset(0x80ffc0)).toBe(0x00ffc0);
    expect(hiRomToFileOffset(0x470000)).toBe(0x070000);
    expect(hiRomToFileOffset(0xffffff)).toBe(0x3fffff);
  });
  it('rejects the system area, WRAM and past-end', () => {
    expect(hiRomToFileOffset(0x004210)).toBeNull();
    expect(hiRomToFileOffset(0x807fff)).toBeNull();
    expect(hiRomToFileOffset(0x7e0000)).toBeNull();
    expect(hiRomToFileOffset(0xf00000, 0x300000)).toBeNull();
  });
});

describe('ExHiROM', () => {
  it('maps the four windows', () => {
    expect(exHiRomToFileOffset(0xc00000)).toBe(0x000000);
    expect(exHiRomToFileOffset(0xffffff)).toBe(0x3fffff);
    expect(exHiRomToFileOffset(0x80ffc0)).toBe(0x00ffc0);
    expect(exHiRomToFileOffset(0x00ffc0)).toBe(0x40ffc0);
    expect(exHiRomToFileOffset(0x400000)).toBe(0x400000);
    expect(exHiRomToFileOffset(0x5f1234)).toBe(0x5f1234);
    expect(exHiRomToFileOffset(0x470000)).toBe(0x470000);
    expect(exHiRomToFileOffset(0x018000)).toBe(0x418000);
    expect(exHiRomToFileOffset(0x3f8000)).toBe(0x7f8000); // only route to the last upper half
  });
  it('rejects WRAM, the system area and past-end', () => {
    expect(exHiRomToFileOffset(0x7e0000)).toBeNull();
    expect(exHiRomToFileOffset(0x004210)).toBeNull();
    expect(exHiRomToFileOffset(0x804210)).toBeNull();
    expect(exHiRomToFileOffset(0x600000, 0x600000)).toBeNull(); // 6 MB image ends at 0x5FFFFF
    expect(exHiRomToFileOffset(0x5fffff, 0x600000)).toBe(0x5fffff);
  });
  it('null control: HiROM and ExHiROM disagree exactly on the $00-$7D banks', () => {
    expect(hiRomToFileOffset(0x470000)).not.toBe(exHiRomToFileOffset(0x470000));
    expect(hiRomToFileOffset(0x00ffc0)).not.toBe(exHiRomToFileOffset(0x00ffc0));
    expect(hiRomToFileOffset(0xc50000)).toBe(exHiRomToFileOffset(0xc50000));
    expect(hiRomToFileOffset(0x858000)).toBe(exHiRomToFileOffset(0x858000));
    // and LoROM differs from both on a HiROM-only window
    expect(loRomToFileOffset(0xc08000)).not.toBe(hiRomToFileOffset(0xc08000));
  });
});

describe('file offset -> CPU', () => {
  const modes: SnesMapMode[] = ['lorom', 'hirom', 'exhirom'];

  it('canonical addresses', () => {
    expect(fileOffsetToLoRom(0x000000)).toBe(0x808000);
    expect(fileOffsetToLoRom(0x3fffff)).toBe(0xffffff);
    expect(fileOffsetToHiRom(0x012345)).toBe(0xc12345);
    expect(fileOffsetToExHiRom(0x012345)).toBe(0xc12345);
    expect(fileOffsetToExHiRom(0x412345)).toBe(0x412345);
    expect(fileOffsetToExHiRom(0x7e8000)).toBe(0x3e8000);
    expect(() => fileOffsetToExHiRom(0x7e0000)).toThrow(RangeError); // $7E:0000 is WRAM, no mirror
    expect(() => fileOffsetToHiRom(0x400000)).toThrow(RangeError);
    expect(() => fileOffsetToCpu('lorom', -1)).toThrow(RangeError);
  });

  it('round-trips every 4 KB of each map (canonical and every mirror)', () => {
    for (const mode of modes) {
      for (let f = 0; f < SNES_MAP_MAX_ROM_SIZE[mode]; f += 0x1000) {
        const mirrors = fileOffsetToCpuMirrors(mode, f + 0x0abc);
        const mirrorsHi = fileOffsetToCpuMirrors(mode, f + 0x0fff);
        for (const c of [...mirrors, ...mirrorsHi]) {
          const back = cpuToFileOffset(mode, c);
          expect(back === f + 0x0abc || back === f + 0x0fff, `${mode} 0x${c.toString(16)}`).toBe(
            true,
          );
        }
        if (f < 0x7e0000 || mode !== 'exhirom' || (f & 0x8000) !== 0)
          expect(mirrors.length).toBeGreaterThan(0);
      }
    }
  });

  it('lists the mirrors each map documents', () => {
    expect(fileOffsetToCpuMirrors('lorom', 0x000010)).toEqual([0x808010, 0x008010]);
    expect(fileOffsetToCpuMirrors('lorom', 0x3f0000)).toEqual([0xfe8000]); // $7E:8000 is WRAM
    expect(fileOffsetToCpuMirrors('hirom', 0x018000)).toEqual([
      0xc18000, 0x418000, 0x818000, 0x018000,
    ]);
    expect(fileOffsetToCpuMirrors('hirom', 0x010000)).toEqual([0xc10000, 0x410000]);
    expect(fileOffsetToCpuMirrors('exhirom', 0x00ffc0)).toEqual([0xc0ffc0, 0x80ffc0]);
    expect(fileOffsetToCpuMirrors('exhirom', 0x40ffc0)).toEqual([0x40ffc0, 0x00ffc0]);
    expect(fileOffsetToCpuMirrors('exhirom', 0x800000)).toEqual([]);
  });
});

describe('mapModeFromHeaderByte', () => {
  it('decodes the map-mode byte, ignoring FastROM', () => {
    expect(mapModeFromHeaderByte(0x20)).toBe('lorom');
    expect(mapModeFromHeaderByte(0x30)).toBe('lorom');
    expect(mapModeFromHeaderByte(0x21)).toBe('hirom');
    expect(mapModeFromHeaderByte(0x31)).toBe('hirom');
    expect(mapModeFromHeaderByte(0x35)).toBe('exhirom'); // Trials of Mana
    expect(mapModeFromHeaderByte(0x23)).toBeNull(); // SA-1
    expect(mapModeFromHeaderByte(0x00)).toBeNull();
  });
});
