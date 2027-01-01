import { useRef, useState } from "react";
import { Check, Shield, ShieldCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { MenuItem, MenuPanel, useMenuPanel } from "@/components/ui/menu-panel";
import type { PermissionPolicy } from "../types";
import { renewAccessNotice, useAccessNoticePending, useAccessWords } from "../accessNotice";
import { useResetOnChange } from "../useResetOnChange";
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
 * approval always shows its name. While another chat's policy loads, the last
 * mode stays drawn, disabled, so the composer row does not jump.
 */
export type { AccessMode };

export function accessModeOf(policy: PermissionPolicy | undefined): AccessMode | null {
  if (!policy) return null;
  return policy.autoApproveProviderPermissions ? "full" : "ask";
}

const LABELS = ACCESS_MODES;

type AccessControlProps = {
  policy: PermissionPolicy | undefined;
  disabled?: boolean;
  onChange: (mode: AccessMode) => void;
};

/** Reads the notice, and keeps no state of its own. React 18 can miss a
 *  store's next change in a component that also sets state while rendering,
 *  which the view below does. */
export function AccessControl(props: AccessControlProps) {
  return <AccessControlView {...props} noticePending={useAccessNoticePending()} />;
}

function AccessControlView({ policy, disabled, onChange, noticePending }: AccessControlProps & { noticePending: boolean }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 220, height: 88, beside: true });
  const mode = accessModeOf(policy);
  const current = mode ? LABELS[mode] : { label: "Access", detail: "" };
  const [lastMode, setLastMode] = useState(mode);
  // Only the words being settled folds with motion. A chat in another mode
  // draws its own state at once.
  const [folding, setFolding] = useState(false);
  useResetOnChange([mode], () => { if (mode) { setLastMode(mode); setFolding(false); } });
  useResetOnChange([noticePending], () => setFolding(!noticePending));
  const drawn = mode ?? lastMode;
  const Icon = drawn === "full" ? ShieldCheck : Shield;
  const spelledOut = drawn === "ask" || (drawn === "full" && noticePending);
  const words = useRef<HTMLSpanElement>(null);
  useAccessWords(words, mode === "full" && spelledOut);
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
        ref={words}
        data-access-words={spelledOut ? "shown" : "folded"}
        className={cn(
          "grid @max-lg/composer:hidden",
          folding && "transition-[grid-template-columns,opacity] duration-(--duration-slow) ease-out-bridge motion-reduce:transition-none",
          spelledOut ? "grid-cols-[1fr] opacity-100" : "grid-cols-[0fr] opacity-0",
        )}
      >
        <span className="min-w-0 overflow-hidden whitespace-nowrap text-ui">
          <span>{drawn ? LABELS[drawn].label : null}</span>
          {drawn === "full" && <span className="font-normal text-muted-foreground @max-2xl/composer:hidden"> · agents act without asking</span>}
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
