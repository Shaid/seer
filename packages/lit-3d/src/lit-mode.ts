/**
 * A Lit mode for a mesh viewer: puts `LitPath` into an engine-3d session, with the Lighting panel and its
 * remembered settings beside the model. The host gives a button and places `element`.
 */
import type { MeshSession } from '@seer-project/engine-3d';
import { DEFAULT_STORE, FOR_RETRO, FOR_WATER, LightingPanel, NOT_FOR_MESHES, NOT_FOR_RETRO, storedSettings } from './panel.js';
import { LitPath, litProblem, type LitSubject } from './lit-path.js';
import { LIT_SCHEMA } from './settings.js';

/** Narrower than this many CSS pixels, the panel goes under the model instead of beside it. */
const NARROW = 720;

export class LitMode {
  /** Holds the viewport and the panel; the host puts it on the page. */
  readonly element: HTMLElement;
  /** Why the browser cannot do it, or null. */
  problem: string | null = null;
  path: LitPath | null = null;
  private readonly session: MeshSession;
  private readonly button: HTMLButtonElement;
  private readonly observer: ResizeObserver;
  private panel: LightingPanel | null = null;
  private open = false;
  private retro = false;
  private readonly store: string;

  constructor(session: MeshSession, button: HTMLButtonElement, store = DEFAULT_STORE) {
    this.store = store;
    this.session = session;
    this.button = button;
    this.problem = litProblem(session.viewport.renderer);
    this.element = document.createElement('div');
    this.element.className = 'model-view';
    session.viewport.container.classList.add('model-stage');
    this.element.append(session.viewport.container);
    this.observer = new ResizeObserver(() => this.element.classList.toggle('narrow', this.element.clientWidth < NARROW));
    this.observer.observe(this.element);
    button.onclick = () => this.show(!this.open);
    this.sync();
  }

  get on(): boolean {
    return this.path !== null;
  }

  /** Draw `subject` lit. False, with `problem` set, if that cannot be done. */
  start(subject: LitSubject): boolean {
    if (this.problem) return false;
    try {
      if (!this.path) {
        const settings = storedSettings(this.store, LIT_SCHEMA);
        this.path = new LitPath(this.session.viewport.renderer);
        this.path.setSettings(settings);
        this.panel = new LightingPanel(settings, (s) => {
          this.path?.setSettings(s);
          this.applicable();
        }, () => this.show(false), { store: this.store, lens: true });
        this.element.append(this.panel.element);
        this.session.viewport.setRenderPath(this.path);
      }
      this.path.target = this.session.viewport.controls.target;
      this.path.setSubject(subject);
      this.retro = !!subject.retro;
      this.applicable();
    } catch (e) {
      this.stop();
      this.problem = e instanceof Error ? e.message : String(e);
      console.error('lit mode:', e);
      return false;
    }
    this.sync();
    return true;
  }

  /** Closer than engine-3d's own framing, which leaves room for the model's whole bounding ball. */
  frame(): void {
    const { camera, controls } = this.session.viewport;
    this.path?.frame(camera, controls.target);
    if (this.path) controls.update();
  }

  /** Show the settings that do something here. */
  private applicable(): void {
    if (!this.path) return;
    const scene = this.path.scenery !== null, water = scene || this.path.floor === 'water', no = this.retro ? NOT_FOR_RETRO : FOR_RETRO;
    this.panel?.showOnly((key) => !no.includes(key) && !NOT_FOR_MESHES.includes(key) && !(scene && key === 'floor') && (water || !FOR_WATER.includes(key)));
  }

  /** Back to three.js's own drawing. */
  stop(): void {
    this.panel?.dispose();
    this.panel = null;
    if (this.path) this.session.viewport.setRenderPath(null); // disposes it
    this.path = null;
    this.sync();
  }

  private show(open: boolean): void {
    this.open = open;
    this.sync();
    if (!open) this.button.focus();
  }

  private sync(): void {
    this.button.classList.toggle('hidden', !this.on);
    this.button.setAttribute('aria-expanded', String(this.on && this.open));
    if (this.panel) this.panel.element.hidden = !this.open;
  }

  dispose(): void {
    this.stop();
    this.observer.disconnect();
    this.button.onclick = null;
    this.element.remove();
  }
}
