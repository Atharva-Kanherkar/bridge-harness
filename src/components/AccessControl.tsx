import { Check, Shield, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import type { PermissionPolicy } from "../types";
import { renewAccessNotice, useAccessNoticePending } from "../accessNotice";
import { ACCESS_MODES, type AccessMode } from "../composerModes";
import { Button } from "@/components/ui/button";

/**
 * The composer's access control: how agent approvals are handled for every
 * chat, chosen where the work happens rather than announced as a warning in
 * the chrome. Two modes, named for what the user gets:
 *
 * - **Full access** — every provider permission is granted automatically, and
 *   workers start without a write-scope card.
 * - **User approval** — Bridge asks before an agent acts.
 *
 * Quiet by design. A mode is a setting, not an alarm, so it wears the same
 * ink as the model control next to it. Full access is the usual mode, so it is
 * only its shield once the words have been seen (accessNotice.ts); User
 * approval always shows its name. Renders a disabled shield until the policy
 * has loaded.
 */
export type { AccessMode };

export function accessModeOf(policy: PermissionPolicy | undefined): AccessMode | null {
  if (!policy) return null;
  return policy.autoApproveProviderPermissions ? "full" : "ask";
}

const LABELS = ACCESS_MODES;

export function AccessControl({ policy, disabled, onChange }: {
  policy: PermissionPolicy | undefined;
  disabled?: boolean;
  onChange: (mode: AccessMode) => void;
}) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 220, height: 88, beside: true });
  const noticePending = useAccessNoticePending();
  const mode = accessModeOf(policy);
  const current = mode ? LABELS[mode] : { label: "Access", detail: "" };
  const Icon = mode === "full" ? ShieldCheck : Shield;
  const spelledOut = mode === "ask" || (mode === "full" && noticePending);
  return <>
    <Button
      ref={menu.triggerRef}
      variant="ghost"
      size="icon"
      disabled={disabled || mode == null}
      onClick={menu.toggle}
      aria-haspopup="menu"
      aria-expanded={menu.open}
      aria-label={`Access: ${current.label}`}
      tooltip={current.detail ? `${current.label}. ${current.detail}` : undefined}
      className="w-auto min-w-0"
    >
      <Icon aria-hidden="true" className="mx-2 shrink-0" />
      <span
        data-access-words={spelledOut ? "shown" : "folded"}
        className={cn(
          "grid transition-[grid-template-columns,opacity] duration-(--duration-slow) ease-out-bridge motion-reduce:transition-none @max-lg/composer:hidden",
          spelledOut ? "grid-cols-[1fr] opacity-100" : "grid-cols-[0fr] opacity-0",
        )}
      >
        <span className="min-w-0 overflow-hidden whitespace-nowrap text-ui">
          <span>{current.label}</span>
          {mode === "full" && <span className="font-normal text-muted-foreground @max-2xl/composer:hidden"> · agents act without asking</span>}
          <span aria-hidden="true" className="inline-block w-2" />
        </span>
      </span>
    </Button>
    <MenuPanel controller={menu} label="Access mode">
      {(["full", "ask"] as AccessMode[]).map(option => <MenuItem
        key={option}
        role="menuitemradio"
        checked={option === mode}
        label={LABELS[option].label}
        leading={option === "full" ? <ShieldCheck size={13} aria-hidden="true" /> : <Shield size={13} aria-hidden="true" />}
        trailing={option === mode ? <Check size={13} aria-hidden="true" /> : undefined}
        onClick={() => {
          if (option !== mode) {
            if (option === "full") renewAccessNotice();
            onChange(option);
          }
          menu.close();
        }}
      />)}
    </MenuPanel>
  </>;
}
