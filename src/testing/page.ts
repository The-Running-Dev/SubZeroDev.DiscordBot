import type { TestContext } from 'node:test';
import type { browser } from './browser.ts';

// Just enough of a browser's page to run the dashboard's own script against the real server.

type Listener = (event: { shiftKey: boolean; preventDefault(): void }) => unknown;

export class Element {
  readonly children: (Element | string)[] = [];
  readonly attributes = new Map<string, string>();
  readonly listeners = new Map<string, Listener[]>();
  readonly tag: string;
  disabled = false;
  /** How often it was shown as a dialog. */
  shown = 0;
  open = false;
  #value: string | undefined;
  #checked: boolean | undefined;
  #hidden: boolean | undefined;

  constructor(tag: string) {
    this.tag = tag;
  }

  setAttribute(name: string, value: unknown): void {
    this.attributes.set(name, String(value));
  }
  get value(): string {
    if (this.#value !== undefined) return this.#value;
    if (this.tag !== 'select') return this.attributes.get('value') ?? '';
    const options = this.all((one) => one.tag === 'option');
    return (options.find((one) => one.attributes.has('selected')) ?? options[0])?.value ?? '';
  }
  set value(value: string) {
    this.#value = value;
  }
  get checked(): boolean {
    return this.#checked ?? this.attributes.has('checked');
  }
  set checked(checked: boolean) {
    this.#checked = checked;
  }
  get hidden(): boolean {
    return this.#hidden ?? this.attributes.has('hidden');
  }
  set hidden(hidden: boolean) {
    this.#hidden = hidden;
  }
  append(...content: (Element | string)[]): void {
    this.children.push(...content);
  }
  replaceChildren(...content: (Element | string)[]): void {
    this.children.splice(0, this.children.length, ...content);
  }
  addEventListener(type: string, listener: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  querySelector(): null {
    return null;
  }
  showModal(): void {
    this.open = true;
    this.shown += 1;
  }
  close(): void {
    this.open = false;
  }

  /** What a person would read, without what is hidden or in a dialog that is closed. */
  get text(): string {
    if (this.hidden || (this.tag === 'dialog' && !this.open)) return '';
    return this.children.map((child) => (typeof child === 'string' ? child : `${child.text}\n`)).join('');
  }
  all(wanted: (one: Element) => boolean): Element[] {
    return this.children.flatMap((child) => (typeof child === 'string' ? [] : [...(wanted(child) ? [child] : []), ...child.all(wanted)]));
  }
  one(wanted: (one: Element) => boolean): Element {
    const [found] = this.all(wanted);
    if (!found) throw new Error('The page has no such element.');
    return found;
  }
  named(name: string): Element {
    return this.one((one) => one.attributes.get('name') === name);
  }
  button(label: string): Element {
    return this.one((one) => one.tag === 'button' && one.text === label);
  }
  /** Waits for what the click started. A disabled button does nothing. */
  async click({ shift = false } = {}): Promise<void> {
    if (this.disabled) return;
    await Promise.all((this.listeners.get('click') ?? []).map((listener) => listener({ shiftKey: shift, preventDefault: () => {} })));
  }
}

let opened = 0;

/** Loads the dashboard at `hash` for a signed-in person, and answers what is in its `<main>`. One page at a time. */
export async function openPage(t: TestContext, person: ReturnType<typeof browser>, hash: string): Promise<Element> {
  const main = new Element('main');
  const listeners: (() => void)[] = [];
  const network = globalThis.fetch;
  const asPage = async (input: string | URL | Request, options: RequestInit = {}) => {
    // The page asks relative addresses; everything else in the process asks full ones.
    if (typeof input !== 'string' || input.startsWith('http')) return network(input, options);
    const { method = 'GET', headers = {}, body } = options;
    const answer = await person.open(`/${input}`, {
      method, headers: { origin: 'http://localhost:8080', ...(headers as Record<string, string>) },
      ...(typeof body === 'string' ? { body: JSON.parse(body) } : {}),
    });
    return new Response(answer.status === 204 ? null : answer.text, { status: answer.status });
  };
  const globals = globalThis as unknown as Record<string, unknown>;
  globals.fetch = asPage;
  globals.document = { querySelector: () => main, createElement: (tag: string) => new Element(tag) };
  globals.location = { hash };
  // Only what stops something is kept: the dashboard's own listener would load the page anew.
  globals.addEventListener = (type: string, listener: () => void, options?: { once?: boolean }) => {
    if (type === 'hashchange' && options?.once) listeners.push(listener);
  };
  t.after(() => {
    // Leaving the page stops what it does by itself.
    for (const listener of listeners) listener();
    globals.fetch = network;
    delete globals.document;
    delete globals.location;
    delete globals.addEventListener;
  });
  await import(`${new URL('../web/static/dashboard.js', import.meta.url).href}?${++opened}`);
  return main;
}
