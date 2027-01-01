import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Api, type TokenSource } from "../api";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

export const API = "https://api.test";

export interface Sent {
  method: string;
  url: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

type Answer = unknown | ((sent: Sent) => Response | unknown);

/**
 * A stand-in for Bridge Cloud: answers by `METHOD /path` (query left out) and
 * records every request. An unknown request fails the test loudly.
 */
export class FakeCloud {
  readonly sent: Sent[] = [];
  readonly answers = new Map<string, Answer>();

  on(route: string, answer: (sent: Sent) => unknown): this;
  on(route: string, answer: unknown): this;
  on(route: string, answer: Answer): this {
    this.answers.set(route, answer);
    return this;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    const headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>));
    const sent: Sent = {
      method: init?.method ?? "GET",
      url: url.toString(),
      path: url.pathname,
      body: bodyOf(init?.body, headers),
      headers,
    };
    this.sent.push(sent);
    const answer = this.answers.get(`${sent.method} ${sent.path}`);
    if (answer === undefined) throw new Error(`unexpected request ${sent.method} ${sent.url}`);
    // An answer may be a promise, so a test can hold it back and answer out of order.
    const value = await (typeof answer === "function" ? (answer as (s: Sent) => unknown)(sent) : answer);
    if (value instanceof Response) return value;
    return Response.json(value);
  };

  /** Requests other than reads. */
  writes(): Sent[] {
    return this.sent.filter((sent) => sent.method !== "GET");
  }

  count(route: string): number {
    return this.sent.filter((sent) => `${sent.method} ${sent.path}` === route).length;
  }
}

/** A JSON body as its value; any other body (a CSV) as its text. */
function bodyOf(body: unknown, headers: Record<string, string>): unknown {
  if (!body) return undefined;
  const type = Object.entries(headers).find(([name]) => name.toLowerCase() === "content-type")?.[1] ?? "";
  return type.startsWith("application/json") ? JSON.parse(String(body)) : String(body);
}

export const refusal = (status: number, error: string) => Response.json({ error }, { status });

export const tokens: TokenSource = { accessToken: async () => "token_test", refresh: async () => {} };

export function apiFor(cloud: FakeCloud): Api {
  return new Api({ api: API }, tokens, "web_0123456789abcdef01234567", cloud.fetch);
}

let root: Root | null = null;
let host: HTMLDivElement | null = null;

export async function render(element: ReactElement): Promise<HTMLDivElement> {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root?.render(element));
  await settle();
  return host;
}

export async function cleanup(): Promise<void> {
  await act(async () => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  document.body.innerHTML = "";
}

/** Let pending promises and the renders they cause finish. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }
}

export function byText<T extends HTMLElement = HTMLElement>(text: string, selector = "button"): T {
  const found = [...document.querySelectorAll<T>(selector)].find((element) => element.textContent?.trim() === text);
  if (!found) throw new Error(`no ${selector} reading "${text}"`);
  return found;
}

export async function click(element: HTMLElement): Promise<void> {
  await act(async () => element.click());
  await settle();
}

export async function type(input: HTMLInputElement, value: string): Promise<void> {
  await act(async () => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Pick `text` in the kit's select labelled `label`. */
export async function choose(label: string, text: string): Promise<void> {
  const trigger = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!trigger) throw new Error(`no select "${label}"`);
  await act(async () => trigger.click());
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent === text);
  if (!option) throw new Error(`no option "${text}" in "${label}"`);
  await act(async () => {
    option.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true }));
    option.click();
  });
  await settle();
}

/** A screen's `reload` when the test does not watch it. */
export const noReload = async () => {};

export const ORG = { id: "org_1", ownerId: "own_org1", name: "Acme", role: "org_owner" as const, managed: true };

/** The same organization, as a plain member it manages opens it. */
export const MEMBER = { ...ORG, role: "member" as const };

/** A button inside the open dialog. */
export function inDialog(text: string): HTMLButtonElement {
  return byText<HTMLButtonElement>(text, '[data-slot="dialog-popup"] button');
}
