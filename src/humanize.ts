export function humanizeApprovalReason(code: string): {
  title: string;
  detail?: string;
} {
  switch (code) {
    case "owned_path_provenance_required":
      return {
        title: "These paths weren't pre-approved by you.",
        detail:
          "The worker proposed them itself, so Bridge needs a one-time authorization.",
      };
    default:
      return { title: humanizeToken(code) };
  }
}

export function humanizeResolution(status: string): string {
  switch (status) {
    case "accept":
    case "accepted":
    case "allow":
      return "Allowed once";
    case "acceptForSession":
      return "Allowed for this session";
    case "decline":
    case "declined":
    case "deny":
      return "Declined";
    default:
      return humanizeToken(status);
  }
}

export function humanizeCheckKind(kind: string): string {
  return humanizeToken(kind);
}

export function humanizeCheckStatus(status: string): string {
  return humanizeToken(status);
}

export function humanizeSteerOutcome(flag: string): string {
  switch (flag.toLowerCase().replaceAll(" ", "_")) {
    case "orchestrator_not_told":
      return "Sent straight to the worker";
    case "not_delivered":
      return "Not delivered";
    case "at_next_step":
      return "Delivered at the next step";
    default:
      return humanizeToken(flag);
  }
}

export function humanizeForestBadge(status: string): string | undefined {
  if (status === "durable") return undefined;
  return humanizeToken(status);
}

export function stripBridgeFences(text: string): string {
  const lines = text.split(/\r\n|\r|\n/);
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const trimmed = lines[index].trim();
    const opensFence = /^`{3,}[ \t]*bridge-[A-Za-z0-9_-]*/i.test(trimmed);
    if (opensFence) {
      let closing = -1;
      for (let cursor = index + 1; cursor < lines.length; cursor++) {
        if (lines[cursor].trim().startsWith("```")) {
          closing = cursor;
          break;
        }
      }
      index = closing >= 0 ? closing + 1 : lines.length;
      continue;
    }
    kept.push(lines[index]);
    index += 1;
  }
  return kept.join("\n").trim();
}

export function humanizeToken(token: string): string {
  const spaced = token
    .replaceAll("_", " ")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

export const LAUNCH_STEPS = ["Policy", "Route", "Workspace", "Start"] as const;

export function launchFailureStep(phase: string): number {
  switch (phase) {
    case "parent":
    case "policy":
    case "capability":
    case "settlement":
      return 0;
    case "routing":
    case "model_resolution":
    case "verification_target":
      return 1;
    case "worktree":
      return 2;
    case "spawn":
      return 3;
    default:
      return -1;
  }
}

const LAUNCH_HARNESS_IDS = /\b(claude|codex|opencode)\b/g;
const LAUNCH_HARNESS_LABELS: Record<string, string> = { claude: "Claude", codex: "Codex", opencode: "OpenCode" };
const LAUNCH_SANDBOX_MODES = /\b(read_only|workspace_write|danger_full_access)\b/g;
const NOT_STARTED = /,?\s*so this delegation was not started(?=[.;:]|$)/i;

export function humanizeLaunchFailure(reason: string): { summary: string; hint?: string } {
  const firstLine = reason.trim().split(/\r?\n/, 1)[0] ?? "";
  const readable = firstLine
    .split(/(`[^`]*`)/)
    .map(part => part.startsWith("`") ? part : part
      .replace(LAUNCH_SANDBOX_MODES, mode => mode.replaceAll("_", "-"))
      .replace(LAUNCH_HARNESS_IDS, id => LAUNCH_HARNESS_LABELS[id] ?? id))
    .join("")
    .replace(NOT_STARTED, "");
  const sentence = /^(.+?[.!?])\s+(\S.*)$/.exec(readable);
  const [summary, hint] = sentence ? [sentence[1], sentence[2]] : [readable, undefined];
  const capitalized = summary.charAt(0).toUpperCase() + summary.slice(1);
  return hint ? { summary: capitalized, hint } : { summary: capitalized };
}
