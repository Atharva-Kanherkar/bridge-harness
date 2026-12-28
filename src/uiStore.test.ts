import { beforeEach, describe, expect, it } from "vitest";
import { useUiStore } from "./uiStore";

describe("UI store modals", () => {
  beforeEach(() => useUiStore.setState({ modal: null }));

  it("opens and replaces the active modal", () => {
    useUiStore.getState().openModal("workspace");
    expect(useUiStore.getState().modal).toBe("workspace");

    useUiStore.getState().openModal("memory");
    expect(useUiStore.getState().modal).toBe("memory");
  });

  it("closes the active modal", () => {
    useUiStore.getState().openModal("router");
    useUiStore.getState().closeModal();

    expect(useUiStore.getState().modal).toBeNull();
  });
});
