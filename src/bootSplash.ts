const HIDE_CLASS = "boot-splash-hide";
const REMOVE_FALLBACK_MS = 400;

export function dismissBootSplash(): void {
  const splash = document.getElementById("boot-splash");
  if (!splash) return;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    splash.classList.add(HIDE_CLASS);
    let removed = false;
    const remove = () => {
      if (removed) return;
      removed = true;
      splash.remove();
    };
    splash.addEventListener("transitionend", remove, { once: true });
    setTimeout(remove, REMOVE_FALLBACK_MS);
  }));
}
