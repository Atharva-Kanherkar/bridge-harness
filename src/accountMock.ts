// The Bridge account outside the desktop app (`bun run dev`, component tests):
// a sign-in that needs no browser and lands on a demo person a moment later.
import type { AccountStatus, BeginAccountSignIn, TeamTelemetryStatus } from "./protocol/generated/protocol";

const DEMO_USER = { id: "user_demo", email: "ada@example.com", name: "Ada Lovelace" };
const SIGN_IN_MS = 1200;

let status: AccountStatus = { state: "signed_out", available: true };
let landing: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function move(next: AccountStatus) {
  status = next;
  listeners.forEach(listener => listener());
}

export function mockAccountStatus(): AccountStatus {
  // The artifacts mock's pages host, so its web links open in Notes.
  return { ...status, pagesOrigin: "https://pages.bridge.test" };
}

export function mockBeginAccountSignIn(): BeginAccountSignIn {
  clearTimeout(landing);
  move({ state: "signing_in", available: true });
  landing = setTimeout(() => move({ state: "signed_in", user: DEMO_USER, available: true }), SIGN_IN_MS);
  return { authorizationUrl: "" };
}

export function mockCancelAccountSignIn(): AccountStatus {
  clearTimeout(landing);
  if (status.state === "signing_in") move({ state: "signed_out", available: true });
  return mockAccountStatus();
}

export function mockSignOutAccount(): AccountStatus {
  clearTimeout(landing);
  move({ state: "signed_out", available: true });
  return mockAccountStatus();
}

/** No organization manages the demo person: nothing is recorded. With
 *  `?mockBudget=warning` or `?mockBudget=over` an organization records them
 *  and their own budget is at 82% or past it. */
export function mockTelemetryStatus(search = typeof location === "undefined" ? "" : location.search): TeamTelemetryStatus {
  const budget = new URLSearchParams(search).get("mockBudget");
  if (budget !== "warning" && budget !== "over") return { level: 0, scope: {}, pending: 0 };
  return {
    level: 2,
    scope: {},
    pending: 0,
    myUsageUrl: "https://console.example/org_demo/me",
    budget: { targetKind: "person", name: DEMO_USER.name, percent: budget === "over" ? 104 : 82, state: budget, monthMicrousd: 50_000_000, spentMicrousd: budget === "over" ? 52_000_000 : 41_000_000, month: new Date().toISOString().slice(0, 7) },
  };
}

export function onMockAccountChanged(handler: () => void): () => void {
  listeners.add(handler);
  return () => { listeners.delete(handler); };
}
