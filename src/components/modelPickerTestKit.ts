import { act } from "react";

/** Searches an open model picker across every provider. */
export async function searchModels(root: ParentNode, query: string) {
  const box = () => root.querySelector<HTMLInputElement>('input[aria-label="Search models"]');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(box(), query);
    box()!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

/** Picks a model by name in an open model picker. */
export async function chooseModel(root: ParentNode, label: string) {
  await searchModels(root, label);
  const option = [...root.querySelectorAll<HTMLElement>('[role="option"]')].find(item => item.textContent?.includes(label));
  if (!option) throw new Error(`the picker does not list ${label}`);
  await act(async () => option.click());
}
