/** Small dependency-free checker: every failure names the exact place in the file, e.g. `arcade.sheet.clips[3].frames[0].cel: …`. */
type Obj = Record<string, unknown>;

const show = (v: unknown): string => {
  const s = JSON.stringify(v) ?? String(v);
  return s.length > 60 ? `${s.slice(0, 57)}...` : s;
};

export class Checker {
  /** True when the file has a newer minor version than this reader. */
  ignoreUnknown = false;
  private readonly root: string;
  private readonly trail: (string | number)[] = [];

  constructor(root: string) {
    this.root = root;
  }

  fail(message: string): never {
    const where = this.trail.map((t) => (typeof t === 'number' ? `[${t}]` : `.${t}`)).join('');
    throw new Error(`${this.root}${where}: ${message}`);
  }

  at<T>(step: string | number, run: () => T): T {
    this.trail.push(step);
    const out = run();
    this.trail.pop();
    return out;
  }

  object(v: unknown): Obj {
    if (typeof v !== 'object' || v === null || Array.isArray(v))
      this.fail(`must be an object, got ${show(v)}`);
    return v as Obj;
  }

  /** Refuses fields that are not in `known`. `ext` and `raw` are allowed on every record and only their outer form is checked. */
  keys(o: Obj, known: readonly string[]): void {
    for (const k in o) {
      if (known.includes(k)) continue;
      if (k === 'ext') this.at(k, () => this.object(o[k]));
      else if (k === 'raw') {
        const r = o[k];
        if (typeof r !== 'string' || r.length % 2 !== 0 || !/^[0-9a-f]*$/.test(r))
          this.fail(`"raw" must be lower-case hex bytes, got ${show(r)}`);
      } else if (!this.ignoreUnknown) this.fail(`unknown field "${k}"`);
    }
  }

  number(o: Obj, key: string): number {
    const v = o[key];
    if (typeof v !== 'number' || !Number.isFinite(v))
      this.fail(`"${key}" must be a finite number, got ${show(v)}`);
    return v as number;
  }

  integer(o: Obj, key: string | number, min = -Infinity, max = Infinity): number {
    const v = o[key as string];
    if (!Number.isInteger(v)) this.fail(`"${key}" must be a whole number, got ${show(v)}`);
    if ((v as number) < min || (v as number) > max)
      this.fail(`"${key}" must be ${min}..${max}, got ${show(v)}`);
    return v as number;
  }

  text(o: Obj, key: string): string {
    const v = o[key];
    if (typeof v !== 'string' || v === '')
      this.fail(`"${key}" must be non-empty text, got ${show(v)}`);
    return v as string;
  }

  flag(o: Obj, key: string): void {
    if (typeof o[key] !== 'boolean')
      this.fail(`"${key}" must be true or false, got ${show(o[key])}`);
  }

  oneOf(o: Obj, key: string, allowed: readonly string[]): string {
    if (!allowed.includes(o[key] as string))
      this.fail(`"${key}" must be one of ${allowed.join(', ')}; got ${show(o[key])}`);
    return o[key] as string;
  }

  /** A file path relative to the file it stands in (or to its repository): no drive, no URL, no absolute path. */
  path(o: Obj, key: string | number): void {
    const v = o[key as string];
    if (typeof v !== 'string' || v === '')
      this.fail(`"${key}" must be a relative path, got ${show(v)}`);
    if (
      /^([a-z][a-z0-9+.-]*:|[\\/~])/i.test(v as string) ||
      /(^|\/)tmp\//.test(v as string) ||
      (v as string).includes('\\')
    )
      this.fail(`"${key}" must be a relative path, got ${show(v)}`);
  }

  list(o: Obj, key: string): unknown[] {
    const v = o[key];
    if (!Array.isArray(v)) this.fail(`"${key}" must be a list, got ${show(v)}`);
    return v as unknown[];
  }

  each(o: Obj, key: string, run: (item: unknown, index: number, list: unknown[]) => void): void {
    const list = this.list(o, key);
    this.trail.push(key, 0);
    for (let i = 0; i < list.length; i++) {
      this.trail[this.trail.length - 1] = i;
      run(list[i], i, list);
    }
    this.trail.length -= 2;
  }

  /** `count` whole numbers in `min..max`. */
  integers(o: Obj, key: string, count: number, min: number, max: number): void {
    const list = this.list(o, key);
    if (list.length !== count) this.fail(`"${key}" must have ${count} entries, got ${list.length}`);
    for (let i = 0; i < count; i++) {
      const v = list[i] as number;
      if (!Number.isInteger(v) || v < min || v > max)
        this.fail(`"${key}"[${i}] must be a whole number ${min}..${max}, got ${show(v)}`);
    }
  }

  unique(seen: Set<string>, id: string): void {
    if (seen.has(id)) this.fail(`duplicate id "${id}"`);
    seen.add(id);
  }
}
