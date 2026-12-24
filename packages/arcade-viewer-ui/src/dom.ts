import type { FileEntry } from './load.js';

type Attrs = Record<string, string | number | boolean>;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Attrs = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'boolean') e.toggleAttribute(k, v);
    else e.setAttribute(k, String(v));
  }
  e.append(...children);
  return e;
}

export const field = (label: string, control: HTMLElement): HTMLLabelElement =>
  el('label', { class: 'avu-field' }, label, control);

export function check(
  label: string,
  checked: boolean,
  change: (on: boolean) => void,
): { row: HTMLLabelElement; input: HTMLInputElement } {
  const input = el('input', { type: 'checkbox' });
  input.checked = checked;
  input.addEventListener('change', () => change(input.checked));
  return { row: el('label', { class: 'avu-check' }, input, label), input };
}

export function button(label: string, title: string, click: () => void): HTMLButtonElement {
  const b = el('button', { type: 'button', title }, label);
  b.addEventListener('click', click);
  return b;
}

export function fillEntries(select: HTMLSelectElement, entries: readonly FileEntry[]): void {
  const groups = new Map<string, HTMLElement>();
  entries.forEach((e, i) => {
    let parent: HTMLElement = select;
    if (e.group) {
      parent = groups.get(e.group) ?? el('optgroup', { label: e.group });
      if (!groups.has(e.group)) select.append(parent);
      groups.set(e.group, parent);
    }
    parent.append(new Option(e.label, String(i)));
  });
}

export function setOptions(
  select: HTMLSelectElement,
  options: { label: string; disabled?: boolean }[],
  selected = 0,
): void {
  select.replaceChildren(
    ...options.map((o, i) => {
      const option = new Option(o.label, String(i), false, i === selected);
      option.disabled = o.disabled === true;
      return option;
    }),
  );
}

/** Sizes a canvas by whole pixels; `aspect` stretches it in CSS only, as the original screen did. */
export function sizeCanvas(
  canvas: HTMLCanvasElement,
  width: number,
  height: number,
  zoom: number,
  aspect: number,
): void {
  canvas.width = width * zoom;
  canvas.height = height * zoom;
  canvas.style.width = `${width * zoom * aspect}px`;
  canvas.style.height = `${height * zoom}px`;
}

const CSS = `
.avu{--avu-line:#8886;display:grid;grid-template-columns:minmax(220px,290px) minmax(0,1fr);gap:12px;height:100%;min-height:0;font:14px/1.4 system-ui,sans-serif}
.avu-side,.avu-main{display:flex;flex-direction:column;gap:8px;min-height:0;min-width:0}
.avu-field{display:flex;flex-direction:column;gap:2px;font-size:12px}
.avu-field select,.avu-field input{font:inherit;font-size:14px;padding:4px;width:100%;box-sizing:border-box}
.avu-check{display:inline-flex;align-items:center;gap:4px;white-space:nowrap}
.avu-bar{display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
.avu-bar button{font:inherit;padding:4px 10px;min-width:36px}
.avu-bar select{font:inherit;padding:3px}
.avu-list{flex:1;min-height:120px;overflow:auto;border:1px solid var(--avu-line);width:100%;font:inherit;font-size:13px}
.avu-view{flex:1;min-height:0;overflow:auto;display:grid;place-items:center;border:1px solid var(--avu-line);background:#30343a}
.avu-view canvas{image-rendering:pixelated;display:block}
.avu-view canvas:focus-visible{outline:2px solid #6af;outline-offset:2px}
.avu-info{margin:0;font-size:13px;min-height:2.8em;font-variant-numeric:tabular-nums}
.avu-error{color:#d33;font-weight:600}
.avu-swatch{display:inline-block;width:10px;height:10px;margin-right:4px;border:1px solid #0006}
@media (max-width:640px){.avu{grid-template-columns:1fr}}
`;

export function addStyle(): void {
  if (document.getElementById('avu-style')) return;
  document.head.append(el('style', { id: 'avu-style' }, CSS));
}
