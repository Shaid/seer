/*
 * m68k-oracle: run an Amiga program's own 68k routines one at a time under musashi.
 *
 * Derived from middilgard's tools/shared/m68k-oracle/oracle.c (the WIME / Spirit / Vengeance / Conan
 * routine oracle). With no new option the load layout, the line protocol and every reply are the
 * same as that harness's, so its verifiers run against this binary unchanged. What was added:
 *
 *   - any number of hunks (allocated from the header's table size, bounds-checked against the file),
 *     placed one after another at --align boundaries (default 64 KB, the old layout);
 *   - HUNK_OVERLAY executables: every overlay node is loaded resident at its own base;
 *   - flat images (--flat BASE): raw bytes at a fixed address, no hunk parse, no A4;
 *   - a configurable memory map (--sentinel, --stack, --heap, --mem-size), with overlap checks;
 *   - optional A4 (--a4 none | HEX | --a4-off HEX) and register presets (--reg a6=2c102);
 *   - CPU type (--cpu 68000 | 68010 | 68EC020 | 68020 | 68030 | 68040);
 *   - bulk memory load and dump (wfile, rfile, --load), unlimited `wb` lines, `regs`, `hunks`, `exec`;
 *   - JSR (d8,An,Xn) and (d8,PC,Xn) call decoding (brief extension word).
 *
 * There is no AmigaOS, no custom chip and no interrupt. Every call made from executable memory is
 * trapped by an instruction hook and either allowed (runs for real) or stubbed (skipped, D0 = a
 * configurable value, the call logged).
 *
 * Addresses. `call`, `region`, `allow`, `allowt`, `trace`, `exec`, stub targets and every logged
 * target/caller are ORIGIN-relative offsets; every other address is absolute. ORIGIN is hunk 0's base
 * for a HUNK file (so offsets are CODE-hunk offsets, as before) and 0 for a flat image (so offsets
 * are the absolute addresses a flat image's disassembly prints). --origin overrides it.
 *
 * Default map: hunk 0 at 0x020000, each later hunk at the next --align boundary after the previous
 * hunk's end; return sentinel 0x001000 (two NOPs); scratch heap 0x100000; stack top 0x200000;
 * memory 4 MB. When the image ends above the heap the heap and stack move up past it (unless set).
 *
 * Usage: m68k-oracle <file> [options]   (`m68k-oracle --help` lists them)
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <stdint.h>
#include "m68k.h"

/* ---- configuration ------------------------------------------------------------------------------ */
#define CIA_LO 0xBFD000u
#define CIA_HI 0xBFF000u
#define CHIP_LO 0xDFF000u
#define CHIP_HI 0xDFF200u
#define MEM_SIZE_MAX CIA_LO /* memory must stay below the CIA window */
#define PAGE_SHIFT 12

static uint32_t MEM_SIZE = 0x400000u;
static uint32_t ORIGIN = 0x020000u;    /* offsets on the protocol are relative to this */
static uint32_t LOAD_BASE = 0x020000u; /* hunk 0 base, or the flat image base */
static uint32_t ALIGN = 0x10000u;
static uint32_t STACK_TOP = 0x200000u, HEAP_BASE = 0x100000u, RET_SENTINEL = 0x001000u;
static int stack_set, heap_set, origin_set, mem_set;
static uint32_t A4_OFF = 0x7FFEu;
static int a4_mode = 0; /* 0 = default (DATA + A4_OFF when there is a hunk 1), 1 = absolute, 2 = none */
static uint32_t a4_abs;
static uint32_t A4_VALUE;
static int32_t gfxbase_disp; /* A4 slot holding graphics.library's base for the InitBitMap emulation (0 = off) */
static int cpu_type = M68K_CPU_TYPE_68000;
static const char *cpu_name = "68000";
static long long max_cycles = 200000000;
static int no_tramp;

typedef struct { int reg; uint32_t val; } preset_t;
static preset_t presets[16]; static int npresets;

/* ---- loaded image ----------------------------------------------------------------------------------- */
typedef struct { uint32_t base, size, type; } hunk_t; /* type: 0x3e9 CODE, 0x3ea DATA, 0x3eb BSS, 0 flat */
static hunk_t *hunks; static uint32_t nhunks;
static int flat_mode;
static uint32_t flat_skip, flat_len;
static uint32_t image_lo, image_hi; /* [lo, hi) of everything loaded */
static uint32_t DATA_BASE, BSS_BASE; /* hunks 1 and 2 (0 when absent), reported by `info` */
static uint32_t tramp_base, tramp_len;
typedef struct { uint32_t lo, hi; } range_t; /* absolute */
static range_t execr[64]; static int nexecr_fixed, nexecr;
static size_t code_len;

static uint8_t *mem, *pristine, *dirty;
static uint32_t NPAGES;
static int fault;
static char fault_msg[128];

static void die(const char *fmt, const char *s) { fprintf(stderr, fmt, s); fputc('\n', stderr); exit(2); }

/* ---- memory callbacks ------------------------------------------------------------------------------- */
static void mark(uint32_t a) { dirty[a >> PAGE_SHIFT] = 1; }
static void flt(const char *what, uint32_t a) {
  if (!fault) { fault = 1; snprintf(fault_msg, sizeof fault_msg, "%s at %06x pc=%06x", what, a, m68k_get_reg(NULL, M68K_REG_PPC)); }
  m68k_end_timeslice();
}
/* Custom-chip window: writes are logged (register offset, size, value), reads answer 0 so a blitter-busy poll on DMACONR
   never spins. CIA window (CIA-B 0xBFD000.., CIA-A 0xBFE001..): stores are logged in the same list with
   reg = 0x4000 + (addr - 0xBFD000). Nothing is emulated. */
typedef struct { uint16_t reg; uint8_t size; uint32_t val; } chipw_t;
static chipw_t chiplog[65536]; static int nchip;
static int is_chip(unsigned a) { return (a >= CHIP_LO && a < CHIP_HI) || (a >= CIA_LO && a < CIA_HI); }
static void chip_write(unsigned a, int size, unsigned v) { if (nchip < 65536) { chiplog[nchip].reg = a >= CIA_LO && a < CIA_HI ? 0x4000 + (a - CIA_LO) : a - CHIP_LO; chiplog[nchip].size = size; chiplog[nchip++].val = v; } }
/* The 68000 drives 24 address lines; the bigger CPUs see the full 32 bits. */
static unsigned amask(unsigned a) { return cpu_type == M68K_CPU_TYPE_68000 || cpu_type == M68K_CPU_TYPE_68010 || cpu_type == M68K_CPU_TYPE_68EC020 ? a & 0xffffff : a; }
unsigned int m68k_read_memory_8(unsigned int a) { a = amask(a); if (is_chip(a)) return 0; if (a >= MEM_SIZE) { flt("read8", a); return 0; } return mem[a]; }
unsigned int m68k_read_memory_16(unsigned int a) { a = amask(a); if (is_chip(a)) return 0; if (a + 1 >= MEM_SIZE) { flt("read16", a); return 0; } return (mem[a] << 8) | mem[a + 1]; }
unsigned int m68k_read_memory_32(unsigned int a) { a = amask(a); if (is_chip(a)) return 0; if (a + 3 >= MEM_SIZE) { flt("read32", a); return 0; } return ((unsigned)mem[a] << 24) | (mem[a + 1] << 16) | (mem[a + 2] << 8) | mem[a + 3]; }
unsigned int m68k_read_immediate_16(unsigned int a) { return m68k_read_memory_16(a); }
unsigned int m68k_read_immediate_32(unsigned int a) { return m68k_read_memory_32(a); }
unsigned int m68k_read_pcrelative_8(unsigned int a) { return m68k_read_memory_8(a); }
unsigned int m68k_read_pcrelative_16(unsigned int a) { return m68k_read_memory_16(a); }
unsigned int m68k_read_pcrelative_32(unsigned int a) { return m68k_read_memory_32(a); }
unsigned int m68k_read_disassembler_8(unsigned int a) { return m68k_read_memory_8(a); }
unsigned int m68k_read_disassembler_16(unsigned int a) { return m68k_read_memory_16(a); }
unsigned int m68k_read_disassembler_32(unsigned int a) { return m68k_read_memory_32(a); }
void m68k_write_memory_8(unsigned int a, unsigned int v) { a = amask(a); if (is_chip(a)) { chip_write(a, 1, v & 0xff); return; } if (a >= MEM_SIZE) { flt("write8", a); return; } mem[a] = v; mark(a); }
void m68k_write_memory_16(unsigned int a, unsigned int v) { a = amask(a); if (is_chip(a)) { chip_write(a, 2, v & 0xffff); return; } if (a + 1 >= MEM_SIZE) { flt("write16", a); return; } mem[a] = v >> 8; mem[a + 1] = v; mark(a); mark(a + 1); }
void m68k_write_memory_32(unsigned int a, unsigned int v) { a = amask(a); if (is_chip(a)) { chip_write(a, 4, v); return; } if (a + 3 >= MEM_SIZE) { flt("write32", a); return; } mem[a] = v >> 24; mem[a + 1] = v >> 16; mem[a + 2] = v >> 8; mem[a + 3] = v; mark(a); mark(a + 3); }
void m68k_write_memory_32_pd(unsigned int a, unsigned int v) { m68k_write_memory_32(a, v); }
unsigned int m68k_int_ack_callback(int l) { (void)l; return M68K_INT_ACK_AUTOVECTOR; }

/* ---- file loading ------------------------------------------------------------------------------------ */
static uint32_t be32(const uint8_t *p) { return ((uint32_t)p[0] << 24) | (p[1] << 16) | (p[2] << 8) | p[3]; }

static uint8_t *slurp(const char *path, size_t *len) {
  FILE *f = fopen(path, "rb");
  if (!f) return NULL;
  fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
  uint8_t *d = malloc(n ? n : 1);
  if (fread(d, 1, n, f) != (size_t)n) { fclose(f); free(d); return NULL; }
  fclose(f); *len = n; return d;
}

static uint32_t align_up(uint32_t v, uint32_t a) { return a ? (v + a - 1) / a * a : v; }

/* Bounds-checked reader over the executable's bytes. */
static const uint8_t *fd_; static size_t fn_, fp_;
static const char *fpath_;
static uint32_t next32(void) { if (fp_ + 4 > fn_) die("%s: truncated HUNK file", fpath_); uint32_t v = be32(fd_ + fp_); fp_ += 4; return v; }
static void skip(size_t n) { if (n > fn_ - fp_) die("%s: truncated HUNK file", fpath_); fp_ += n; }

/* Reads a HUNK_HEADER body (after the 0x3f3 tag): returns first and last hunk numbers, fills sizes. */
static void read_header(uint32_t *first, uint32_t *last, uint32_t **sizes_out, uint32_t *table) {
  for (;;) { uint32_t n = next32(); if (!n) break; skip((size_t)n * 4); } /* resident library names */
  *table = next32(); *first = next32(); *last = next32();
  if (*last < *first || *last - *first >= 65536) die("%s: bad hunk range in HUNK_HEADER", fpath_);
  uint32_t n = *last - *first + 1;
  uint32_t *s = malloc(n * sizeof *s);
  for (uint32_t i = 0; i < n; i++) s[i] = (next32() & 0x3fffffffu) * 4;
  *sizes_out = s;
}

static void ensure_hunks(uint32_t n) {
  if (n <= nhunks) return;
  hunks = realloc(hunks, n * sizeof *hunks);
  memset(hunks + nhunks, 0, (n - nhunks) * sizeof *hunks);
  nhunks = n;
}

/* Places hunks [first, last] after `*next` and returns nothing; `*next` moves past them. */
static void place(uint32_t first, uint32_t last, const uint32_t *sizes, uint32_t *next) {
  ensure_hunks(last + 1);
  for (uint32_t i = first; i <= last; i++) {
    hunks[i].base = *next; hunks[i].size = sizes[i - first];
    /* The next hunk starts at the next boundary strictly after this one's start (a 0-byte hunk still takes a slot). */
    uint32_t end = *next + (hunks[i].size ? hunks[i].size : 1);
    if (end < *next || end > MEM_SIZE_MAX) die("%s: hunks do not fit in memory (try a smaller --align)", fpath_);
    *next = align_up(end, ALIGN);
  }
}

/* Loads the hunks of one HUNK_HEADER group (the root, or an overlay node) whose numbers are [first, last]. */
static void load_group(uint32_t first, uint32_t last) {
  uint32_t cur = first;
  while (fp_ < fn_ && cur <= last) {
    uint32_t t = next32() & 0x3fffffffu;
    if (t == 0x3e9 || t == 0x3ea) {
      uint32_t len = next32() * 4;
      if (len > fn_ - fp_) die("%s: truncated hunk payload", fpath_);
      if (len > hunks[cur].size) die("%s: hunk payload larger than its declared size", fpath_);
      memcpy(mem + hunks[cur].base, fd_ + fp_, len); fp_ += len;
      hunks[cur].type = t;
    } else if (t == 0x3eb) { next32(); hunks[cur].type = t; }
    else if (t == 0x3ec) {
      for (;;) {
        uint32_t cnt = next32(); if (!cnt) break;
        uint32_t tgt = next32();
        if (tgt >= nhunks) die("%s: HUNK_RELOC32 names a hunk that does not exist", fpath_);
        for (uint32_t i = 0; i < cnt; i++) {
          uint32_t r = next32();
          if (r + 4 > hunks[cur].size) die("%s: HUNK_RELOC32 offset outside its hunk", fpath_);
          uint32_t off = hunks[cur].base + r;
          uint32_t v = be32(mem + off) + hunks[tgt].base;
          mem[off] = v >> 24; mem[off + 1] = v >> 16; mem[off + 2] = v >> 8; mem[off + 3] = v;
        }
      }
    } else if (t == 0x3f0) { /* HUNK_SYMBOL: names resolve in the client */
      for (;;) { uint32_t w = next32(); if (!w) break; skip((size_t)(w & 0xffffffu) * 4 + 4); }
    } else if (t == 0x3f1) { skip((size_t)next32() * 4); } /* HUNK_DEBUG */
    else if (t == 0x3e8) { skip((size_t)next32() * 4); } /* HUNK_NAME */
    else if (t == 0x3f2) cur++;
    else { char m[64]; snprintf(m, sizeof m, "%%s: unsupported hunk type %x", t); die(m, fpath_); }
  }
  if (cur <= last) die("%s: file ends inside a hunk group", fpath_);
}

static void load_hunk_file(const char *path) {
  size_t n; uint8_t *d = slurp(path, &n);
  if (!d) { perror(path); exit(2); }
  fd_ = d; fn_ = n; fp_ = 0; fpath_ = path;
  if (n < 4 || be32(d) != 0x3f3) die("%s: not a HUNK executable", path);
  fp_ = 4;
  uint32_t first, last, table, *sizes;
  read_header(&first, &last, &sizes, &table);
  if (first != 0) die("%s: root HUNK_HEADER does not start at hunk 0", path);
  ensure_hunks(table > last + 1 ? table : last + 1);
  uint32_t next = LOAD_BASE;
  place(first, last, sizes, &next); free(sizes);
  load_group(first, last);
  /* HUNK_OVERLAY: skip the overlay table, then each node is a HUNK_HEADER group closed by HUNK_BREAK. Every node is
     loaded resident at its own base (the program's overlay manager never runs), so overlay code is callable directly. */
  while (fp_ + 4 <= fn_) {
    uint32_t t = next32() & 0x3fffffffu;
    if (t == 0x3f5) { uint32_t ts = next32(); skip((size_t)(ts + 1) * 4); }
    else if (t == 0x3f6) {}
    else if (t == 0x3f3) {
      read_header(&first, &last, &sizes, &table);
      place(first, last, sizes, &next); free(sizes);
      load_group(first, last);
    } else if (t == 0) {} /* padding */
    else { char m[64]; snprintf(m, sizeof m, "%%s: unsupported hunk type %x after the root", t); die(m, path); }
  }
  free(d);
  image_lo = LOAD_BASE; image_hi = next;
  for (uint32_t i = 0; i < nhunks; i++)
    if (hunks[i].type == 0x3e9 && nexecr_fixed < 64) { execr[nexecr_fixed].lo = hunks[i].base; execr[nexecr_fixed++].hi = hunks[i].base + hunks[i].size; }
  code_len = hunks[0].size;
  DATA_BASE = nhunks > 1 ? hunks[1].base : 0;
  BSS_BASE = nhunks > 2 ? hunks[2].base : 0;
  /* SAS/C small-data jump table: a run of `JMP.L abs` trampolines at the start of the DATA hunk. */
  if (!no_tramp && nhunks > 1 && hunks[1].type == 0x3ea) {
    tramp_base = DATA_BASE;
    for (tramp_len = 0; tramp_len + 6 <= hunks[1].size && (mem[tramp_base + tramp_len] << 8 | mem[tramp_base + tramp_len + 1]) == 0x4ef9; tramp_len += 6) {}
  }
}

static void load_flat(const char *path) {
  size_t n; uint8_t *d = slurp(path, &n);
  if (!d) { perror(path); exit(2); }
  if (flat_skip > n) die("%s: --skip is past the end of the file", path);
  size_t len = flat_len ? flat_len : n - flat_skip;
  if (len > n - flat_skip) die("%s: --len runs past the end of the file", path);
  if ((uint64_t)LOAD_BASE + len > MEM_SIZE_MAX) die("%s: flat image does not fit in memory", path);
  memcpy(mem + LOAD_BASE, d + flat_skip, len);
  free(d);
  ensure_hunks(1); hunks[0].base = LOAD_BASE; hunks[0].size = len; hunks[0].type = 0;
  image_lo = LOAD_BASE; image_hi = LOAD_BASE + len; code_len = len;
  execr[0].lo = image_lo; execr[0].hi = image_hi; nexecr_fixed = 1;
}

/* ---- trap policy ------------------------------------------------------------------------------------- */
static range_t allowed[64]; static int nallowed;
/* Target-only allow list: a routine here runs for real when called, but its own calls are still stubbed. */
static range_t allowed_t[16]; static int nallowed_t;
typedef struct { uint32_t target, val; } ret_t;
static ret_t rets[256]; static int nrets;
/* Per-target return sequences: the k-th stubbed call of `target` returns vals[k] (the last value repeats). */
typedef struct { uint32_t target, n, idx, vals[512]; } seq_t;
static seq_t seqs[16]; static int nseqs;
typedef struct { uint32_t target, caller, arg[16]; } stub_t;
static stub_t stublog[4096]; static int nstub;
typedef struct { uint32_t target, caller, arg; } trace_t;
static trace_t tracelog[65536]; static int ntrace; static range_t traced[8]; static int ntraced;
/* Scripted side effects of a stubbed callee: on its NTH call (0-based among that target's stubbed calls) write VAL of SIZE
   bytes at ADDR, or end the run (`stubstop`). */
typedef struct { uint32_t target, nth, addr, size, val, stop; } swr_t;
static swr_t swrites[64]; static int nswr;
static uint32_t stop_pc, stop_pc2;
static int stopped, stop_hit;

static int in_allowed_t(uint32_t off) { for (int i = 0; i < nallowed_t; i++) if (off >= allowed_t[i].lo && off < allowed_t[i].hi) return 1; return 0; }
static int in_allowed(uint32_t off) { for (int i = 0; i < nallowed; i++) if (off >= allowed[i].lo && off < allowed[i].hi) return 1; return 0; }
static int in_exec(uint32_t pc) { for (int i = 0; i < nexecr; i++) if (pc >= execr[i].lo && pc < execr[i].hi) return 1; return 0; }
static uint32_t ret_for(uint32_t t) {
  for (int i = nseqs - 1; i >= 0; i--)
    if (seqs[i].target == t && seqs[i].n) { seq_t *q = &seqs[i]; uint32_t v = q->vals[q->idx < q->n ? q->idx : q->n - 1]; q->idx++; return v; }
  for (int i = nrets - 1; i >= 0; i--) if (rets[i].target == t) return rets[i].val;
  return 0;
}
static uint32_t rd32(uint32_t a) { return a + 3 < MEM_SIZE ? be32(mem + a) : 0; }
static int16_t rd16s(uint32_t a) { return a + 1 < MEM_SIZE ? (int16_t)((mem[a] << 8) | mem[a + 1]) : 0; }

/* Effective address of a brief-format (d8,base,Xn) extension word at `ext`; 0 with *ok = 0 for the 68020 full format. */
static uint32_t brief_ea(uint32_t base, uint32_t ext, int *ok) {
  uint16_t w = (uint16_t)rd16s(ext);
  if (w & 0x100) { *ok = 0; return 0; }
  int xr = (w >> 12) & 7;
  uint32_t x = m68k_get_reg(NULL, (w & 0x8000 ? M68K_REG_A0 : M68K_REG_D0) + xr);
  if (!(w & 0x800)) x = (uint32_t)(int32_t)(int16_t)x;
  if (cpu_type != M68K_CPU_TYPE_68000 && cpu_type != M68K_CPU_TYPE_68010) x <<= (w >> 9) & 3;
  *ok = 1;
  return base + (int8_t)(w & 0xff) + x;
}

/* Decode a JSR/BSR at pc: returns instruction length and the call target, 0 if not a call, -1 if undecodable. */
static int decode_call(uint32_t pc, uint32_t *target) {
  uint32_t op = (mem[pc] << 8) | mem[pc + 1];
  if ((op & 0xff00) == 0x6100) { /* BSR */
    int d = op & 0xff;
    if (d == 0) { *target = pc + 2 + rd16s(pc + 2); return 4; }
    if (d == 0xff) { *target = pc + 2 + (int32_t)rd32(pc + 2); return 6; }
    *target = pc + 2 + (int8_t)d; return 2;
  }
  if ((op & 0xffc0) != 0x4e80) return 0; /* JSR */
  int mode = (op >> 3) & 7, reg = op & 7, ok;
  if (mode == 2) { *target = m68k_get_reg(NULL, M68K_REG_A0 + reg); return 2; }
  if (mode == 5) {
    uint32_t ea = m68k_get_reg(NULL, M68K_REG_A0 + reg) + rd16s(pc + 2);
    /* SAS/C jump-table slot: a `JMP.L abs` trampoline in the DATA hunk. */
    *target = (rd16s(ea) == 0x4ef9 || (uint16_t)rd16s(ea) == 0x4ef9) ? rd32(ea + 2) : ea;
    return 4;
  }
  if (mode == 6) { *target = brief_ea(m68k_get_reg(NULL, M68K_REG_A0 + reg), pc + 2, &ok); return ok ? 4 : -1; }
  if (mode == 7 && reg == 2) { *target = pc + 2 + rd16s(pc + 2); return 4; }
  if (mode == 7 && reg == 3) { *target = brief_ea(pc + 2, pc + 2, &ok); return ok ? 4 : -1; }
  if (mode == 7 && reg == 0) { *target = (uint32_t)(int32_t)rd16s(pc + 2); return 4; }
  if (mode == 7 && reg == 1) { *target = rd32(pc + 2); return 6; }
  return -1;
}

/* Native services: a call whose target is a registered address (`svc ADDR KIND`) is answered by the harness instead of
   running or being stubbed. 1 open(D1=name) 2 read(D1=handle,D2=buf,D3=len) 3 seek(D1=handle,D2=offset,D3=-1/0/1)
   4 alloc(D0=bytes, zeroed, bump) 5 release 6 close 7 no-op. Host files (`hostfile NAME PATH`, matched on the last path
   component, case-insensitively) persist across `reset`; handles are 1-based indices. */
typedef struct { uint32_t addr, kind; } svc_t;
static svc_t svcs[8]; static int nsvc;
typedef struct { char name[64]; uint8_t *data; uint32_t size, pos; } hfile_t;
static hfile_t hfiles[64]; static int nhf;
static char openlog[64][64]; static int nopenlog;
static uint32_t bump_ptr, bump_end;

static int svc_call(uint32_t target, unsigned pc, int len) {
  for (int i = 0; i < nsvc; i++) if (svcs[i].addr == target) {
    uint32_t d0 = 0;
    uint32_t d1 = m68k_get_reg(NULL, M68K_REG_D1), d2 = m68k_get_reg(NULL, M68K_REG_D2), d3 = m68k_get_reg(NULL, M68K_REG_D3);
    switch (svcs[i].kind) {
      case 1: {
        char nm[64]; int n = 0, b = 0;
        for (uint32_t a = d1; n < 63 && a < MEM_SIZE && mem[a]; a++) { nm[n++] = mem[a]; if (mem[a] == '/' || mem[a] == ':') b = n; }
        nm[n] = 0;
        if (nopenlog < 64) strcpy(openlog[nopenlog++], nm);
        for (int f = 0; f < nhf; f++) if (!strcasecmp(hfiles[f].name, nm + b)) { hfiles[f].pos = 0; d0 = f + 1; break; }
        break; }
      case 2: {
        if (d1 >= 1 && d1 <= (uint32_t)nhf) {
          hfile_t *f = &hfiles[d1 - 1]; uint32_t n = d3; if (n > f->size - f->pos) n = f->size - f->pos;
          if (d2 + n <= MEM_SIZE) { for (uint32_t k = 0; k < n; k++) m68k_write_memory_8(d2 + k, f->data[f->pos + k]); f->pos += n; d0 = n; }
        }
        break; }
      case 3: {
        if (d1 >= 1 && d1 <= (uint32_t)nhf) {
          hfile_t *f = &hfiles[d1 - 1]; d0 = f->pos; int32_t off = (int32_t)d2, mode = (int32_t)d3;
          int64_t np = mode < 0 ? off : mode == 0 ? (int64_t)f->pos + off : (int64_t)f->size + off;
          if (np < 0 || np > f->size) d0 = (uint32_t)-1; else f->pos = (uint32_t)np;
        } else d0 = (uint32_t)-1;
        break; }
      case 4: {
        uint32_t n = (m68k_get_reg(NULL, M68K_REG_D0) + 3) & ~3u;
        if (bump_ptr && bump_ptr + n <= bump_end) { d0 = bump_ptr; for (uint32_t k = 0; k < n; k++) m68k_write_memory_8(d0 + k, 0); bump_ptr += n; }
        break; }
      default: break; /* 5 release, 6 close, 7 no-op: D0 = 0 */
    }
    m68k_set_reg(M68K_REG_D0, d0);
    m68k_set_reg(M68K_REG_PC, pc + len);
    return 1;
  }
  return 0;
}

static void stop_at_sentinel(int hit) {
  stopped = 1; stop_hit = hit; m68k_set_reg(M68K_REG_PC, RET_SENTINEL + 2); m68k_end_timeslice();
}

/* Returns 1 when the instruction at `pc` was a call that got stubbed (PC now points after it), 0 otherwise. */
static int hook_once(unsigned int pc) {
  if (pc == RET_SENTINEL || (stop_pc && pc == stop_pc) || (stop_pc2 && pc == stop_pc2)) {
    stop_at_sentinel((stop_pc2 && pc == stop_pc2) ? 2 : 1); return 0;
  }
  if (tramp_len && pc >= tramp_base && pc < tramp_base + tramp_len) return 0; /* SAS/C JMP.L trampoline: checked at the JSR */
  /* Library vector reached by `JMP d16(A6)` from a SAS/C trampoline: graphics.library InitBitMap (-390) is emulated;
     the library base is whatever the test planted at the A4 slot given by --gfxbase-a4. */
  {
    uint32_t base = gfxbase_disp ? rd32(A4_VALUE + (uint32_t)gfxbase_disp) : 0;
    if (base && pc == base - 390u) {
      uint32_t bm = m68k_get_reg(NULL, M68K_REG_A0), depth = m68k_get_reg(NULL, M68K_REG_D0) & 0xff;
      uint32_t w = m68k_get_reg(NULL, M68K_REG_D1) & 0xffff, h = m68k_get_reg(NULL, M68K_REG_D2) & 0xffff;
      uint32_t bpr = ((w + 15) >> 4) << 1;
      if (bm + 40 < MEM_SIZE) {
        mem[bm] = bpr >> 8; mem[bm + 1] = bpr & 0xff; mem[bm + 2] = h >> 8; mem[bm + 3] = h & 0xff;
        mem[bm + 4] = 0; mem[bm + 5] = depth; mem[bm + 6] = 0; mem[bm + 7] = 0;
        for (int i = 8; i < 40; i++) mem[bm + i] = 0;
      }
      uint32_t sp = m68k_get_reg(NULL, M68K_REG_SP);
      m68k_set_reg(M68K_REG_PC, rd32(sp)); m68k_set_reg(M68K_REG_SP, sp + 4);
      return 0;
    }
  }
  if (!in_exec(pc)) { flt(flat_mode ? "pc outside the image" : "pc outside CODE", pc); return 0; }
  uint32_t target; int len = decode_call(pc, &target);
  if (!len) return 0;
  if (len < 0) { flt("unhandled JSR addressing mode", pc); return 0; }
  if (nsvc && svc_call(target, pc, len)) return 1;
  uint32_t off = target - ORIGIN, cpc = pc - ORIGIN;
  for (int i = 0; i < ntraced; i++) if (off >= traced[i].lo && off < traced[i].hi && ntrace < 65536) {
    tracelog[ntrace].target = off; tracelog[ntrace].caller = cpc;
    tracelog[ntrace++].arg = rd32(m68k_get_reg(NULL, M68K_REG_SP));
  }
  if (in_allowed(cpc) || in_allowed(off) || in_allowed_t(off)) return 0;
  if (nstub < 4096) {
    stub_t *s = &stublog[nstub++];
    uint32_t sp = m68k_get_reg(NULL, M68K_REG_SP);
    s->target = off; s->caller = cpc;
    for (int i = 0; i < 16; i++) s->arg[i] = rd32(sp + 4 * i);
    uint32_t k = 0; for (int i = 0; i < nstub - 1; i++) if (stublog[i].target == off) k++;
    for (int i = 0; i < nswr; i++) if (swrites[i].target == off && swrites[i].nth == k) {
      swr_t *w = &swrites[i];
      if (w->stop) { stop_at_sentinel(3); return 0; }
      if (w->size == 1) m68k_write_memory_8(w->addr, w->val);
      else if (w->size == 2) m68k_write_memory_16(w->addr, w->val);
      else m68k_write_memory_32(w->addr, w->val);
    }
  }
  m68k_set_reg(M68K_REG_D0, ret_for(off));
  m68k_set_reg(M68K_REG_PC, pc + len);
  return 1;
}

/* musashi fetches the instruction at the PC the hook leaves behind without calling the hook for it, so a call that
   directly follows a stubbed call would run for real: keep intercepting while the hook skips calls. */
void m68k_oracle_hook(unsigned int pc) {
  for (int guard = 0; guard < 64 && hook_once(pc); guard++) pc = m68k_get_reg(NULL, M68K_REG_PC);
}

/* ---- driver ------------------------------------------------------------------------------------------- */
static void reset_state(void) {
  for (uint32_t i = 0; i < NPAGES; i++) if (dirty[i]) { memcpy(mem + ((size_t)i << PAGE_SHIFT), pristine + ((size_t)i << PAGE_SHIFT), 1u << PAGE_SHIFT); dirty[i] = 0; }
  nchip = 0; nsvc = 0; nopenlog = 0; bump_ptr = bump_end = 0; nstub = 0; nswr = 0; nrets = 0; nseqs = 0; ntrace = 0; ntraced = 0; fault = 0; stopped = 0; stop_pc = 0; stop_pc2 = 0;
  for (int r = 0; r < 8; r++) { m68k_set_reg(M68K_REG_D0 + r, 0); m68k_set_reg(M68K_REG_A0 + r, 0); }
  m68k_set_reg(M68K_REG_A4, A4_VALUE);
  for (int i = 0; i < npresets; i++) m68k_set_reg(presets[i].reg, presets[i].val);
  m68k_set_reg(M68K_REG_SP, STACK_TOP);
  m68k_set_reg(M68K_REG_SR, 0x2000);
}

static int run(void) {
  stopped = 0; fault = 0;
  long long total = 0;
  while (!stopped && !fault && total < max_cycles) total += m68k_execute(100000);
  return (int)(total > 0x7fffffff ? 0x7fffffff : total);
}

static int regid(const char *n) {
  if ((n[0] == 'd' || n[0] == 'a') && n[1] >= '0' && n[1] <= '7' && !n[2]) return (n[0] == 'd' ? M68K_REG_D0 : M68K_REG_A0) + (n[1] - '0');
  if (!strcmp(n, "sr")) return M68K_REG_SR;
  if (!strcmp(n, "pc")) return M68K_REG_PC;
  if (!strcmp(n, "sp")) return M68K_REG_SP;
  return -1;
}

static void finish_run(int cyc) {
  if (fault) printf("err %s\n", fault_msg);
  else if (!stopped) printf("err timeout\n");
  else printf("ok d0=%x d1=%x cyc=%d stubs=%d stop=%d\n", m68k_get_reg(NULL, M68K_REG_D0), m68k_get_reg(NULL, M68K_REG_D1), cyc, nstub, stop_hit);
}

static const char *htype(uint32_t t) { return t == 0x3e9 ? "code" : t == 0x3ea ? "data" : t == 0x3eb ? "bss" : t == 0 ? "flat" : "none"; }

/* Marks every page of [a, a + n) dirty, so `reset` restores it. */
static void mark_range(uint32_t a, uint32_t n) { for (uint32_t p = a >> PAGE_SHIFT; n && p <= (a + n - 1) >> PAGE_SHIFT; p++) dirty[p] = 1; }

static void handle_command(char *line) {
  char c[32]; unsigned a, b;
  if (sscanf(line, "%31s", c) < 1) return;
  if (!strcmp(c, "info"))
    printf("ok code=%x data=%x bss=%x a4=%x stack=%x codelen=%zx tramp=%x mode=%s origin=%x nh=%u lo=%x hi=%x heap=%x sentinel=%x memsize=%x cpu=%s\n",
           LOAD_BASE, DATA_BASE, BSS_BASE, A4_VALUE, STACK_TOP, code_len, tramp_len, flat_mode ? "flat" : "hunk", ORIGIN, nhunks,
           image_lo, image_hi, HEAP_BASE, RET_SENTINEL, MEM_SIZE, cpu_name);
  else if (!strcmp(c, "hunks")) {
    printf("ok %u", nhunks);
    for (uint32_t i = 0; i < nhunks; i++) printf(" %s:%x:%x", htype(hunks[i].type), hunks[i].base, hunks[i].size);
    puts("");
  }
  else if (!strcmp(c, "reset")) { reset_state(); puts("ok"); }
  else if (!strcmp(c, "w8") && sscanf(line, "%*s %x %x", &a, &b) == 2) { m68k_write_memory_8(a, b); puts("ok"); }
  else if (!strcmp(c, "w16") && sscanf(line, "%*s %x %x", &a, &b) == 2) { m68k_write_memory_16(a, b); puts("ok"); }
  else if (!strcmp(c, "w32") && sscanf(line, "%*s %x %x", &a, &b) == 2) { m68k_write_memory_32(a, b); puts("ok"); }
  else if (!strcmp(c, "wb") && sscanf(line, "%*s %x", &a) == 1) {
    /* wb ADDR HEX: any length (lines are read whole). */
    char *p = line; while (*p == ' ') p++; while (*p && *p != ' ') p++; while (*p == ' ') p++; while (*p && *p != ' ') p++; while (*p == ' ') p++;
    for (; p[0] && p[1] && p[0] != '\n'; p += 2) { unsigned v; if (sscanf(p, "%2x", &v) != 1) break; m68k_write_memory_8(a++, v); }
    puts("ok");
  }
  else if (!strcmp(c, "r8") && sscanf(line, "%*s %x", &a) == 1) printf("ok %x\n", m68k_read_memory_8(a));
  else if (!strcmp(c, "r16") && sscanf(line, "%*s %x", &a) == 1) printf("ok %x\n", m68k_read_memory_16(a));
  else if (!strcmp(c, "r32") && sscanf(line, "%*s %x", &a) == 1) printf("ok %x\n", m68k_read_memory_32(a));
  else if (!strcmp(c, "rb") && sscanf(line, "%*s %x %x", &a, &b) == 2) { printf("ok "); for (unsigned i = 0; i < b; i++) printf("%02x", m68k_read_memory_8(a + i)); puts(""); }
  else if (!strcmp(c, "wfile")) {
    /* wfile ADDR SKIP LEN PATH: copy LEN bytes (0 = to the end) from SKIP in a host file to ADDR. Cleared by `reset`. */
    unsigned sk, ln; int used = 0;
    if (sscanf(line, "%*s %x %x %x %n", &a, &sk, &ln, &used) == 3 && used) {
      char *path = line + used; path[strcspn(path, "\r\n")] = 0;
      size_t n; uint8_t *d = slurp(path, &n);
      if (!d) { puts("err wfile open"); return; }
      if (sk > n || (ln && ln > n - sk)) { free(d); puts("err wfile range"); return; }
      size_t len = ln ? ln : n - sk;
      if ((uint64_t)a + len > MEM_SIZE) { free(d); puts("err wfile outside memory"); return; }
      memcpy(mem + a, d + sk, len); mark_range(a, (uint32_t)len); free(d);
      printf("ok %zx\n", len);
    } else puts("err bad wfile");
  }
  else if (!strcmp(c, "rfile")) {
    /* rfile ADDR LEN PATH: write LEN bytes of memory at ADDR to a host file. */
    int used = 0;
    if (sscanf(line, "%*s %x %x %n", &a, &b, &used) == 2 && used) {
      char *path = line + used; path[strcspn(path, "\r\n")] = 0;
      if ((uint64_t)a + b > MEM_SIZE) { puts("err rfile outside memory"); return; }
      FILE *f = fopen(path, "wb");
      if (!f || fwrite(mem + a, 1, b, f) != b) { if (f) fclose(f); puts("err rfile write"); return; }
      fclose(f); puts("ok");
    } else puts("err bad rfile");
  }
  else if (!strcmp(c, "setreg")) { char n[8]; if (sscanf(line, "%*s %7s %x", n, &a) == 2 && regid(n) >= 0) { m68k_set_reg(regid(n), a); puts("ok"); } else puts("err bad setreg"); }
  else if (!strcmp(c, "getreg")) { char n[8]; if (sscanf(line, "%*s %7s", n) == 1 && regid(n) >= 0) printf("ok %x\n", m68k_get_reg(NULL, regid(n))); else puts("err bad getreg"); }
  else if (!strcmp(c, "regs")) {
    printf("ok");
    for (int r = 0; r < 8; r++) printf(" d%d=%x", r, m68k_get_reg(NULL, M68K_REG_D0 + r));
    for (int r = 0; r < 8; r++) printf(" a%d=%x", r, m68k_get_reg(NULL, M68K_REG_A0 + r));
    printf(" pc=%x sr=%x\n", m68k_get_reg(NULL, M68K_REG_PC), m68k_get_reg(NULL, M68K_REG_SR));
  }
  else if (!strcmp(c, "allowt")) {
    if (sscanf(line, "%*s %x %x", &a, &b) != 2) puts("err bad allowt");
    else if (nallowed_t >= 16) puts("err allowt list full");
    else { allowed_t[nallowed_t].lo = a; allowed_t[nallowed_t++].hi = b; puts("ok"); }
  }
  else if (!strcmp(c, "allow")) {
    if (sscanf(line, "%*s %x %x", &a, &b) != 2) puts("err bad allow");
    else if (nallowed >= 64) puts("err allow list full");
    else { allowed[nallowed].lo = a; allowed[nallowed++].hi = b; puts("ok"); }
  }
  else if (!strcmp(c, "exec")) {
    /* exec LO HI: also treat ORIGIN-relative [LO, HI) as executable (code copied to RAM, a second image). */
    if (sscanf(line, "%*s %x %x", &a, &b) != 2) puts("err bad exec");
    else if (nexecr >= 64) puts("err exec list full");
    else { execr[nexecr].lo = ORIGIN + a; execr[nexecr++].hi = ORIGIN + b; puts("ok"); }
  }
  else if (!strcmp(c, "stubseq")) {
    /* stubseq TARGET V1 V2 ...: successive stubbed calls of TARGET return V1, V2, ... (the last repeats). */
    char *p = strchr(line, ' '); unsigned t = 0, v; int used = 0;
    if (nseqs >= 16) puts("err stubseq list full");
    else if (p && sscanf(p, "%x%n", &t, &used) == 1) {
      seq_t *q = &seqs[nseqs++]; q->target = t; q->n = 0; q->idx = 0; p += used;
      while (q->n < 512 && sscanf(p, "%x%n", &v, &used) == 1) { q->vals[q->n++] = v; p += used; }
      puts("ok");
    } else puts("err bad stubseq");
  }
  else if (!strcmp(c, "stubwrite")) {
    /* stubwrite TARGET NTH ADDR SIZE VAL: on the NTH (0-based) stubbed call of TARGET, write VAL of SIZE (1/2/4) bytes at ADDR. */
    unsigned t, n, ad, sz, v;
    if (nswr >= 64) puts("err stubwrite list full");
    else if (sscanf(line, "%*s %x %x %x %x %x", &t, &n, &ad, &sz, &v) == 5 && (sz == 1 || sz == 2 || sz == 4)) {
      swrites[nswr++] = (swr_t){t, n, ad, sz, v, 0}; puts("ok");
    } else puts("err bad stubwrite");
  }
  else if (!strcmp(c, "stubstop")) {
    /* stubstop TARGET NTH: end the run (stop=3) when the NTH (0-based) stubbed call of TARGET is made. */
    unsigned t, n;
    if (nswr >= 64) puts("err stubwrite list full");
    else if (sscanf(line, "%*s %x %x", &t, &n) == 2) { swrites[nswr++] = (swr_t){t, n, 0, 0, 0, 1}; puts("ok"); } else puts("err bad stubstop");
  }
  else if (!strcmp(c, "stubret")) {
    if (sscanf(line, "%*s %x %x", &a, &b) != 2) puts("err bad stubret");
    else if (nrets >= 256) puts("err stubret list full");
    else { rets[nrets].target = a; rets[nrets++].val = b; puts("ok"); }
  }
  else if (!strcmp(c, "trace")) {
    if (sscanf(line, "%*s %x %x", &a, &b) != 2) puts("err bad trace");
    else if (ntraced >= 8) puts("err trace list full");
    else { traced[ntraced].lo = a; traced[ntraced++].hi = b; puts("ok"); }
  }
  else if (!strcmp(c, "tracelog")) {
    printf("ok %d", ntrace);
    for (int i = 0; i < ntrace; i++) printf(" %x@%x(%x)", tracelog[i].target, tracelog[i].caller, tracelog[i].arg);
    puts("");
  }
  else if (!strcmp(c, "chiplog")) {
    printf("ok %d", nchip);
    for (int i = 0; i < nchip; i++) printf(" %x:%d:%x", chiplog[i].reg, chiplog[i].size, chiplog[i].val);
    puts("");
  }
  else if (!strcmp(c, "dasm") && sscanf(line, "%*s %x %x", &a, &b) == 2) {
    /* dasm LO HI: disassemble ORIGIN-relative [LO,HI) with musashi's own disassembler (one `addr: text` line each, ';'-joined). */
    char buf[128]; uint32_t pc = ORIGIN + a; printf("ok ");
    while (pc < ORIGIN + b) { unsigned n = m68k_disassemble(buf, pc, cpu_type); printf("%x:%s;", pc - ORIGIN, buf); pc += n; }
    puts("");
  }
  else if (!strcmp(c, "svc")) {
    if (sscanf(line, "%*s %x %x", &a, &b) != 2) puts("err bad svc");
    else if (nsvc >= 8) puts("err svc list full");
    else { svcs[nsvc].addr = a; svcs[nsvc++].kind = b; puts("ok"); }
  }
  else if (!strcmp(c, "bump") && sscanf(line, "%*s %x %x", &a, &b) == 2) { bump_ptr = a; bump_end = b; puts("ok"); }
  else if (!strcmp(c, "hostfile")) {
    char nm[64], path[1024];
    /* "hostfile<TAB>NAME<TAB>PATH": names and paths may hold spaces */
    if (nhf >= 64) puts("err hostfile list full");
    else if (sscanf(line, "%*s %63[^\t]\t%1023[^\n]", nm, path) == 2) {
      size_t n; uint8_t *d = slurp(path, &n);
      if (!d) puts("err hostfile open");
      else { strcpy(hfiles[nhf].name, nm); hfiles[nhf].data = d; hfiles[nhf].size = n; hfiles[nhf++].pos = 0; puts("ok"); }
    } else puts("err bad hostfile");
  }
  else if (!strcmp(c, "openlog")) { printf("ok %d", nopenlog); for (int i = 0; i < nopenlog; i++) printf("|%s", openlog[i]); puts(""); }
  else if (!strcmp(c, "chipclear")) { nchip = 0; puts("ok"); }
  else if (!strcmp(c, "stubs")) {
    printf("ok %d", nstub);
    for (int i = 0; i < nstub; i++) printf(" %x@%x(%x,%x,%x,%x)", stublog[i].target, stublog[i].caller, stublog[i].arg[0], stublog[i].arg[1], stublog[i].arg[2], stublog[i].arg[3]);
    puts("");
  }
  else if (!strcmp(c, "stubsw") || !strcmp(c, "stubsx")) {
    /* Like `stubs`, with twelve (stubsw) or sixteen (stubsx) stack words per entry, for long C argument lists. */
    int words = c[5] == 'w' ? 12 : 16;
    printf("ok %d", nstub);
    for (int i = 0; i < nstub; i++) {
      printf(" %x@%x(", stublog[i].target, stublog[i].caller);
      for (int k = 0; k < words; k++) printf(k ? ",%x" : "%x", stublog[i].arg[k]);
      printf(")");
    }
    puts("");
  }
  else if (!strcmp(c, "call")) {
    /* call ENTRY_OFFSET [args...]: cdecl-style long args pushed right to left. */
    unsigned args[16]; int na = 0; char *p = line + 4; unsigned entry;
    if (sscanf(p, "%x", &entry) != 1) { puts("err bad call"); return; }
    while (*p == ' ') p++;
    while (*p && *p != ' ') p++;
    while (na < 16 && sscanf(p, "%x", &args[na]) == 1) { na++; while (*p == ' ') p++; while (*p && *p != ' ') p++; }
    uint32_t sp = m68k_get_reg(NULL, M68K_REG_SP);
    for (int i = na - 1; i >= 0; i--) { sp -= 4; m68k_write_memory_32(sp, args[i]); }
    sp -= 4; m68k_write_memory_32(sp, RET_SENTINEL);
    m68k_set_reg(M68K_REG_SP, sp); m68k_set_reg(M68K_REG_PC, ORIGIN + entry);
    stop_pc = 0; int cyc = run(); finish_run(cyc);
    m68k_set_reg(M68K_REG_SP, sp + 4 + 4 * na);
  }
  else if (!strcmp(c, "region") && sscanf(line, "%*s %x %x", &a, &b) == 2) {
    /* region START_OFF END_OFF [END2_OFF]: run from ORIGIN+START until PC reaches ORIGIN+END (or END2). */
    unsigned b2 = 0; int n = sscanf(line, "%*s %x %x %x", &a, &b, &b2);
    m68k_set_reg(M68K_REG_PC, ORIGIN + a); stop_pc = ORIGIN + b; stop_pc2 = n == 3 ? ORIGIN + b2 : 0;
    int cyc = run(); finish_run(cyc);
  }
  else puts("err unknown command");
}

/* ---- options ------------------------------------------------------------------------------------------- */
static const char *USAGE =
  "usage: m68k-oracle <file> [options]\n"
  "  --flat BASE        load <file> as a raw image at BASE (no hunk parse, no A4); offsets are absolute\n"
  "  --skip N           flat: skip N header bytes of <file>          --len N   flat: load only N bytes\n"
  "  --base ADDR        HUNK: base of hunk 0 (default 20000)        --align N HUNK: hunk alignment (default 10000)\n"
  "  --origin ADDR      address offset 0 means on the protocol (default: hunk 0's base, or 0 for --flat)\n"
  "  --a4 HEX|none      plant A4 at an absolute address, or not at all (default HUNK: DATA + --a4-off)\n"
  "  --a4-off HEX       A4 = hunk 1 base + HEX (default 7ffe)\n"
  "  --reg NAME=HEX     preset a register on every reset (repeatable): --reg a6=2c102\n"
  "  --gfxbase-a4 DISP  emulate graphics.library InitBitMap through the base stored at DISP(A4)\n"
  "  --cpu TYPE         68000 (default), 68010, 68EC020, 68020, 68030, 68040\n"
  "  --sentinel ADDR    return sentinel (two NOPs; default 1000)    --stack ADDR  stack top (default 200000)\n"
  "  --heap ADDR        scratch heap reported by info (default 100000) --mem-size N memory size (default 400000)\n"
  "  --load ADDR:SKIP:LEN:PATH  bake host-file bytes into memory before the first reset (LEN 0 = to the end)\n"
  "  --max-cycles N     cycle budget per call/region (decimal, default 200000000)\n"
  "  --no-tramp         do not look for a SAS/C JMP.L jump table at the start of hunk 1\n"
  "All numbers are hex unless marked decimal.\n";

typedef struct { uint32_t addr, skip, len; const char *path; } preload_t;
static preload_t preloads[16]; static int npreloads;

static uint32_t hexarg(const char *s, const char *opt) {
  char *e; unsigned long v = strtoul(s, &e, 16);
  if (!*s || *e) die("bad number for %s", opt);
  return (uint32_t)v;
}

static void parse_options(int argc, char **argv) {
  for (int i = 2; i < argc; i++) {
    const char *o = argv[i];
    if (!strcmp(o, "--no-tramp")) { no_tramp = 1; continue; }
    if (i + 1 >= argc) die("option %s needs a value", o);
    const char *v = argv[++i];
    if (!strcmp(o, "--a4-off")) A4_OFF = hexarg(v, o);
    else if (!strcmp(o, "--gfxbase-a4")) gfxbase_disp = (int32_t)strtol(v, NULL, 10);
    else if (!strcmp(o, "--flat")) { flat_mode = 1; LOAD_BASE = hexarg(v, o); }
    else if (!strcmp(o, "--skip")) flat_skip = hexarg(v, o);
    else if (!strcmp(o, "--len")) flat_len = hexarg(v, o);
    else if (!strcmp(o, "--base")) LOAD_BASE = hexarg(v, o);
    else if (!strcmp(o, "--align")) { ALIGN = hexarg(v, o); if (!ALIGN || (ALIGN & 3)) die("%s must be a non-zero multiple of 4", o); }
    else if (!strcmp(o, "--origin")) { ORIGIN = hexarg(v, o); origin_set = 1; }
    else if (!strcmp(o, "--a4")) { if (!strcmp(v, "none")) a4_mode = 2; else { a4_mode = 1; a4_abs = hexarg(v, o); } }
    else if (!strcmp(o, "--reg")) {
      char n[8]; unsigned x;
      if (npresets >= 16 || sscanf(v, "%7[^=]=%x", n, &x) != 2 || regid(n) < 0) die("bad --reg %s (want NAME=HEX)", v);
      presets[npresets].reg = regid(n); presets[npresets++].val = x;
    }
    else if (!strcmp(o, "--cpu")) {
      static const struct { const char *n; int t; } cpus[] = {{"68000", M68K_CPU_TYPE_68000}, {"68010", M68K_CPU_TYPE_68010}, {"68EC020", M68K_CPU_TYPE_68EC020},
        {"68020", M68K_CPU_TYPE_68020}, {"68030", M68K_CPU_TYPE_68030}, {"68040", M68K_CPU_TYPE_68040}};
      int k = -1; for (int j = 0; j < 6; j++) if (!strcasecmp(v, cpus[j].n)) k = j;
      if (k < 0) die("unknown --cpu %s", v);
      cpu_type = cpus[k].t; cpu_name = cpus[k].n;
    }
    else if (!strcmp(o, "--sentinel")) RET_SENTINEL = hexarg(v, o);
    else if (!strcmp(o, "--stack")) { STACK_TOP = hexarg(v, o); stack_set = 1; }
    else if (!strcmp(o, "--heap")) { HEAP_BASE = hexarg(v, o); heap_set = 1; }
    else if (!strcmp(o, "--mem-size")) { MEM_SIZE = hexarg(v, o); mem_set = 1; }
    else if (!strcmp(o, "--max-cycles")) max_cycles = strtoll(v, NULL, 10);
    else if (!strcmp(o, "--load")) {
      unsigned ad, sk, ln; int used = 0;
      if (npreloads >= 16 || sscanf(v, "%x:%x:%x:%n", &ad, &sk, &ln, &used) != 3 || !used) die("bad --load %s (want ADDR:SKIP:LEN:PATH)", v);
      preloads[npreloads++] = (preload_t){ad, sk, ln, v + used};
    }
    else die("unknown option %s", o);
  }
  if (flat_mode && !origin_set) ORIGIN = 0;
}

static int overlaps(uint32_t a0, uint32_t a1, uint32_t b0, uint32_t b1) { return a0 < b1 && b0 < a1; }

int main(int argc, char **argv) {
  if (argc < 2 || !strcmp(argv[1], "--help") || !strcmp(argv[1], "-h")) { fputs(USAGE, argc < 2 ? stderr : stdout); return argc < 2 ? 2 : 0; }
  parse_options(argc, argv);
  mem = calloc(MEM_SIZE_MAX, 1); /* the image is laid out before the final size is known; trimmed below */
  if (!mem) die("%s", "out of memory");
  if (flat_mode) load_flat(argv[1]); else load_hunk_file(argv[1]);
  if (!flat_mode && !origin_set) ORIGIN = LOAD_BASE;
  /* An image that runs into the default heap pushes heap and stack above it. */
  if (image_hi > HEAP_BASE && !heap_set) HEAP_BASE = align_up(image_hi, 0x10000);
  if (STACK_TOP <= HEAP_BASE && !stack_set) STACK_TOP = HEAP_BASE + 0x100000;
  if (!mem_set && STACK_TOP > MEM_SIZE) MEM_SIZE = align_up(STACK_TOP, 0x100000);
  if (MEM_SIZE > MEM_SIZE_MAX || (MEM_SIZE & ((1u << PAGE_SHIFT) - 1))) die("%s", "--mem-size must be a multiple of 4 KB below 0xBFD000");
  if (image_hi > MEM_SIZE || STACK_TOP > MEM_SIZE || HEAP_BASE > MEM_SIZE) die("%s", "the image, heap or stack lies outside --mem-size");
  if (overlaps(RET_SENTINEL, RET_SENTINEL + 4, image_lo, image_hi)) die("%s", "the return sentinel lies inside the image: move it with --sentinel");
  if (RET_SENTINEL < 8 || RET_SENTINEL + 4 > MEM_SIZE) die("%s", "the return sentinel must lie in memory, above the reset vector");
  if (overlaps(HEAP_BASE, STACK_TOP, image_lo, image_hi)) die("%s", "the image overlaps the heap/stack area: move them with --heap/--stack");
  if (image_lo < 8) die("%s", "the image overlaps the reset vector (addresses 0-7)");
  mem[RET_SENTINEL] = 0x4e; mem[RET_SENTINEL + 1] = 0x71; mem[RET_SENTINEL + 2] = 0x4e; mem[RET_SENTINEL + 3] = 0x71;
  for (int i = 0; i < npreloads; i++) {
    size_t n; uint8_t *d = slurp(preloads[i].path, &n);
    if (!d) { perror(preloads[i].path); return 2; }
    preload_t *l = &preloads[i];
    if (l->skip > n || (l->len && l->len > n - l->skip)) die("--load %s: range outside the file", l->path);
    size_t len = l->len ? l->len : n - l->skip;
    if ((uint64_t)l->addr + len > MEM_SIZE) die("--load %s: outside memory", l->path);
    memcpy(mem + l->addr, d + l->skip, len); free(d);
  }
  /* reset vector: SSP, PC */
  mem[0] = STACK_TOP >> 24; mem[1] = (STACK_TOP >> 16) & 0xff; mem[2] = (STACK_TOP >> 8) & 0xff; mem[3] = STACK_TOP & 0xff;
  mem[4] = 0; mem[5] = 0; mem[6] = 0; mem[7] = 0x10;
  A4_VALUE = a4_mode == 1 ? a4_abs : a4_mode == 2 || flat_mode || nhunks < 2 ? 0 : DATA_BASE + A4_OFF;
  if (gfxbase_disp && !A4_VALUE) die("%s", "--gfxbase-a4 needs an A4");
  nexecr = nexecr_fixed;
  mem = realloc(mem, MEM_SIZE);
  NPAGES = MEM_SIZE >> PAGE_SHIFT;
  dirty = calloc(NPAGES, 1);
  pristine = malloc(MEM_SIZE);
  if (!mem || !dirty || !pristine) die("%s", "out of memory");
  memcpy(pristine, mem, MEM_SIZE);
  m68k_init(); m68k_set_cpu_type(cpu_type); m68k_pulse_reset();
  reset_state();
  setvbuf(stdout, NULL, _IOLBF, 0);
  char *line = NULL; size_t cap = 0;
  while (getline(&line, &cap, stdin) > 0) { if (!strncmp(line, "quit", 4)) break; handle_command(line); }
  free(line);
  return 0;
}
