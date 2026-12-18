import { act } from "react";

const tick = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });

export const menuItems = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]')];

const names = (item: HTMLElement, label: string) => item.getAttribute("aria-label") === label || Boolean(item.textContent?.startsWith(label));

export async function openMenuItem(scope: ParentNode, menu: string, label: string): Promise<HTMLButtonElement | undefined> {
  const trigger = scope.querySelector<HTMLButtonElement>(`button[aria-label="${menu}"],button[aria-label^="${menu}: "]`);
  if (!trigger) throw new Error(`no menu button "${menu}"`);
  if (trigger.getAttribute("aria-expanded") !== "true") await act(async () => { trigger.click(); });
  return menuItems().find(item => names(item, label));
}

export async function chooseMenuItem(scope: ParentNode, menu: string, label: string): Promise<void> {
  const item = await openMenuItem(scope, menu, label);
  if (!item) throw new Error(`no "${label}" in "${menu}"; it has ${menuItems().map(each => each.textContent).join(", ") || "nothing"}`);
  await act(async () => { item.click(); });
}

export async function openSearch(scope: ParentNode, label: string): Promise<HTMLInputElement> {
  const field = () => scope.querySelector<HTMLInputElement>(`input[aria-label="${label}"]`);
  if (!field()) {
    const trigger = scope.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
    if (!trigger) throw new Error(`no search "${label}"`);
    await act(async () => { trigger.click(); });
    if (!field()) await tick();
  }
  return field()!;
}
