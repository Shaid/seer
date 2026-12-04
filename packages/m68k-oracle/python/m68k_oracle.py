"""Python client for the m68k-oracle core (csrc/oracle.c), standard library only.

Same model as the TypeScript client: queue commands on a Script, run them in one process, get the
replies of the commands you asked for back in order. Offsets given to call/region/allow/stub commands
are ORIGIN-relative (hunk-0 offsets for a HUNK executable, absolute addresses for a flat image);
every other address is absolute. The memory map is the core's own `info` reply.

    from m68k_oracle import Target, Script, parse_call, parse_bytes
    mw1 = Target('midwinter', ['data/explore/Midwinter/Disk.1'],
                 flat=(0x800, 0x339b6, 0x2cae8), sentinel=0x300000, regs={'a6': 0x2c102})
    s = Script(mw1)
    s.reset(); s.write_file(0x4a104, 'data/explore/Midwinter/Disk.1', 0x3026a, 10000)
    r = s.call(0x16aaa); grid = s.read_bytes(0x404c4, 40000)
    out = s.run(); print(parse_call(out[r]), len(parse_bytes(out[grid])))

The core binary is $M68K_ORACLE_BIN, else ./build/oracle/m68k-oracle (build it with the package's
`build-m68k-oracle` bin).
"""
from __future__ import annotations

import os
import re
import subprocess
from dataclasses import dataclass, field
from typing import Optional


def oracle_binary() -> str:
    return os.environ.get('M68K_ORACLE_BIN', os.path.join(os.getcwd(), 'build', 'oracle', 'm68k-oracle'))


def _h(n: int) -> str:
    return format(n & 0xFFFFFFFF, 'x')


@dataclass
class Target:
    """A program and how to load it. Every keyword maps onto one core flag (`m68k-oracle --help`)."""
    id: str
    executables: list[str]
    flat: Optional[tuple[int, int, int]] = None  # (base, skip, len); len 0 = to the end
    base: Optional[int] = None
    align: Optional[int] = None
    origin: Optional[int] = None
    a4: Optional[int | str] = None  # absolute, or 'none'
    a4_offset: Optional[int] = None
    regs: dict[str, int] = field(default_factory=dict)
    cpu: Optional[str] = None
    sentinel: Optional[int] = None
    stack_top: Optional[int] = None
    heap: Optional[int] = None
    mem_size: Optional[int] = None
    loads: list[tuple[int, str, int, int]] = field(default_factory=list)  # (addr, path, skip, len)
    max_cycles: Optional[int] = None
    no_trampolines: bool = False
    args: list[str] = field(default_factory=list)
    expect: dict[str, int | str] = field(default_factory=dict)  # map fields run() checks
    binary: Optional[str] = None

    def executable(self) -> Optional[str]:
        return next((p for p in self.executables if os.path.exists(p)), None)

    def available(self) -> bool:
        return os.path.exists(self.binary or oracle_binary()) and self.executable() is not None

    def core_args(self) -> list[str]:
        a: list[str] = []
        if self.flat:
            b, sk, ln = self.flat
            a += ['--flat', _h(b)]
            if sk: a += ['--skip', _h(sk)]
            if ln: a += ['--len', _h(ln)]
        for flag, v in (('--base', self.base), ('--align', self.align), ('--origin', self.origin),
                        ('--a4-off', self.a4_offset), ('--sentinel', self.sentinel), ('--stack', self.stack_top),
                        ('--heap', self.heap), ('--mem-size', self.mem_size)):
            if v is not None: a += [flag, _h(v)]
        if self.a4 is not None: a += ['--a4', 'none' if self.a4 == 'none' else _h(int(self.a4))]
        for r, v in self.regs.items(): a += ['--reg', f'{r}={_h(v)}']
        if self.cpu: a += ['--cpu', self.cpu]
        for addr, path, skip, ln in self.loads: a += ['--load', f'{_h(addr)}:{_h(skip)}:{_h(ln)}:{path}']
        if self.max_cycles is not None: a += ['--max-cycles', str(self.max_cycles)]
        if self.no_trampolines: a.append('--no-tramp')
        return a + list(self.args)


@dataclass
class Reply:
    ok: bool
    text: str


_INFO_HEX = ('code', 'data', 'bss', 'a4', 'stack', 'codelen', 'tramp', 'origin', 'lo', 'hi', 'heap', 'sentinel', 'memsize')


def parse_info(r: Reply) -> dict:
    _check(r)
    f = dict(kv.split('=', 1) for kv in r.text.split())
    m = {k: int(f[k], 16) for k in _INFO_HEX}
    m.update(mode=f['mode'], nh=int(f['nh']), cpu=f['cpu'])
    return m


def _spawn(t: Target, script: str) -> list[str]:
    exe = t.executable()
    if not exe:
        raise FileNotFoundError(f'{t.id}: program file not found ({", ".join(t.executables)})')
    p = subprocess.run([t.binary or oracle_binary(), exe, *t.core_args()], input=script,
                       capture_output=True, text=True)
    if p.returncode != 0:
        raise RuntimeError(f'{t.id}: m68k-oracle exited {p.returncode}: {p.stderr.strip()}')
    return p.stdout.split('\n')


def layout(t: Target) -> tuple[dict, list[tuple[str, int, int]]]:
    """The core's memory map and hunk placement [(type, base, size)] for a target."""
    info, hunks = _spawn(t, 'info\nhunks\nquit\n')[:2]
    placed = [(ty, int(b, 16), int(s, 16)) for ty, b, s in (p.split(':') for p in hunks[3:].split()[1:])]
    return parse_info(Reply(info.startswith('ok'), info[3:])), placed


class Script:
    """A queued batch of oracle commands; run() executes it in a single process."""

    def __init__(self, target: Target):
        self.target = target
        self.lines: list[str] = []
        self.wanted: list[int] = []
        self.map: Optional[dict] = None

    def _cmd(self, line: str) -> None:
        self.lines.append(line)

    def _want(self, line: str) -> int:
        self.lines.append(line)
        self.wanted.append(len(self.lines) - 1)
        return len(self.wanted) - 1

    # memory and registers
    def reset(self): self._cmd('reset')
    def w8(self, a, v): self._cmd(f'w8 {_h(a)} {_h(v & 0xFF)}')
    def w16(self, a, v): self._cmd(f'w16 {_h(a)} {_h(v & 0xFFFF)}')
    def w32(self, a, v): self._cmd(f'w32 {_h(a)} {_h(v)}')
    def wb(self, a, data: bytes): self._cmd(f'wb {_h(a)} {bytes(data).hex()}')
    def write_file(self, a, path, skip=0, length=0) -> int: return self._want(f'wfile {_h(a)} {_h(skip)} {_h(length)} {path}')
    def read_file(self, a, length, path) -> int: return self._want(f'rfile {_h(a)} {_h(length)} {path}')
    def set_reg(self, name, v): self._cmd(f'setreg {name} {_h(v)}')
    def get_reg(self, name) -> int: return self._want(f'getreg {name}')
    def regs(self) -> int: return self._want('regs')
    def read(self, width, a) -> int: return self._want(f'r{width} {_h(a)}')
    def read_bytes(self, a, n) -> int: return self._want(f'rb {_h(a)} {_h(n)}')

    # trap policy
    def allow(self, lo, hi): self._cmd(f'allow {_h(lo)} {_h(hi)}')
    def allow_target(self, lo, hi): self._cmd(f'allowt {_h(lo)} {_h(hi)}')
    def exec_range(self, lo, hi): self._cmd(f'exec {_h(lo)} {_h(hi)}')
    def trace(self, lo, hi): self._cmd(f'trace {_h(lo)} {_h(hi)}')
    def trace_log(self) -> int: return self._want('tracelog')
    def stub_return(self, target, d0): self._cmd(f'stubret {_h(target)} {_h(d0)}')
    def stub_sequence(self, target, values): self._cmd(' '.join([f'stubseq {_h(target)}', *map(_h, values)]))
    def stub_write(self, target, nth, a, size, v): self._cmd(f'stubwrite {_h(target)} {_h(nth)} {_h(a)} {_h(size)} {_h(v)}')
    def stub_stop(self, target, nth): self._cmd(f'stubstop {_h(target)} {_h(nth)}')
    def stub_log(self) -> int: return self._want('stubs')
    def stub_log_wide(self) -> int: return self._want('stubsw')
    def chip_log(self) -> int: return self._want('chiplog')
    def chip_clear(self): self._cmd('chipclear')
    def dasm(self, lo, hi) -> int: return self._want(f'dasm {_h(lo)} {_h(hi)}')

    # execution
    def call(self, entry, *args) -> int: return self._want(' '.join([f'call {_h(entry)}', *map(_h, args)]))
    def region(self, start, end, end2=None) -> int:
        return self._want(f'region {_h(start)} {_h(end)}' + ('' if end2 is None else f' {_h(end2)}'))

    def run(self) -> list[Reply]:
        out = _spawn(self.target, 'info\n' + '\n'.join(self.lines) + '\nquit\n')
        if len(out) - 1 < len(self.lines) + 1:
            raise RuntimeError(f'oracle returned {len(out) - 1} replies for {len(self.lines) + 1} commands')
        self.map = parse_info(Reply(out[0].startswith('ok'), out[0][3:]))
        for k, v in self.target.expect.items():
            if self.map.get(k) != v:
                raise RuntimeError(f'{self.target.id}: harness {k} is {self.map.get(k)}, expected {v}')
        replies = []
        for i in self.wanted:
            line = out[i + 1]
            ok = line.startswith('ok')
            replies.append(Reply(ok, line[3 if ok else 4:]))
        return replies


def _check(r: Reply) -> None:
    if not r.ok:
        raise RuntimeError(f'oracle: {r.text}')


def parse_call(r: Reply) -> dict:
    """d0/d1 (signed 32-bit), cycles, stubs, stop (1 returned/end, 2 end2, 3 stub_stop)."""
    _check(r)
    m = re.search(r'd0=([0-9a-f]+) d1=([0-9a-f]+) cyc=(\d+) stubs=(\d+) stop=(\d+)', r.text)
    if not m:
        raise RuntimeError(f'bad call reply: {r.text}')
    s32 = lambda x: x - (1 << 32) if x & 0x80000000 else x
    return dict(d0=s32(int(m[1], 16)), d1=s32(int(m[2], 16)), cycles=int(m[3]), stubs=int(m[4]), stop=int(m[5]))


def parse_hex(r: Reply) -> int:
    _check(r)
    return int(r.text, 16)


def parse_bytes(r: Reply) -> bytes:
    _check(r)
    return bytes.fromhex(r.text.strip())


def parse_regs(r: Reply) -> dict[str, int]:
    _check(r)
    return {k: int(v, 16) for k, v in (kv.split('=') for kv in r.text.split())}


def parse_stubs(r: Reply) -> list[dict]:
    _check(r)
    out = []
    for p in r.text.split()[1:]:
        m = re.fullmatch(r'([0-9a-f]+)@([0-9a-f]+)\(([0-9a-f,]+)\)', p)
        if not m:
            raise RuntimeError(f'bad stub entry {p}')
        out.append(dict(target=int(m[1], 16), caller=int(m[2], 16), args=[int(x, 16) for x in m[3].split(',')]))
    return out


def parse_dasm(r: Reply) -> list[tuple[int, str]]:
    _check(r)
    return [(int(l.split(':', 1)[0], 16), l.split(':', 1)[1]) for l in r.text.split(';') if l.strip()]
