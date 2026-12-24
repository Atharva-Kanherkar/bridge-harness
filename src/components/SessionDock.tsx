import { useId, useRef } from "react";
import { FolderGit2, Maximize2, Minimize2, Plus, X } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "./ui/button";
import { PaneState } from "./ui/pane";
import { RowButton } from "./ui/row";
import { Tip } from "./ui/tooltip";
import { MenuPanel, useMenuPanel } from "./ui/menu-panel";
import {
  DEFAULT_DOCK_WIDTH,
  MIN_DOCK_WIDTH,
  MAX_DOCK_WIDTH,
  clampDockWidth,
  DOCK_BADGE_MAX,
  dockBadgeText,
  dockPaneChord,
  type DockAction,
  type DockPaneId,
  type DockState,
} from "../dockLayout";
import { formatShortcut } from "@/lib/platform";
import type { SessionPullRequest } from "../protocol/generated/protocol";
import { DockOverview } from "./DockOverview";

// The trailing dock: a resizable pane that sits beside the conversation and
// never on top of it. This component is presentational — layout state comes in
// through props and every transition leaves through one action callback — and
// its DOM is deliberately stable: the pane container is the same node whether
// the dock is open, collapsed, expanded, or hidden, because a switch of mode
// must never unmount a shell, an editor buffer, or a scroll position.

export type DockPaneDescriptor = {
  id: DockPaneId;
  label: string;
  icon: LucideIcon;
  available: boolean;
  /** Why the pane cannot apply here — rendered instead of an empty frame. */
  unavailableReason?: string;
  /** Count badge (e.g. dirty files). Rendered whether or not the pane is active. */
  badge?: number;
  /** A state that needs the human — waiting_for_you, a pending approval, a
   *  failure. Rendered as a pulsing warning dot on the tab and the toolbar. */
  alert?: boolean;
};

export type SessionDockProps = {
  state: DockState;
  panes: DockPaneDescriptor[];
  /** Width available to the whole split, for clamping divider drags. */
  availableWidth: number;
  /** Below the sheet threshold the dock overlays the conversation instead of
   * splitting with it; the scrim click collapses. */
  sheet: boolean;
  /** Fullscreen hides the dock without unmounting or mutating it. */
  concealed?: boolean;
  onAction: (action: DockAction) => void;
  onConnectFolder?: () => void;
  /** Panes this chat does not show on its strip yet, offered behind the +
   *  menu. Their bodies, if ever opened, stay mounted. */
  hiddenPanes?: DockPaneDescriptor[];
  /** Add a hidden pane to this chat and open it. */
  onAddPane?: (pane: DockPaneId) => void;
  /** Show the Overview card while the dock is shut. It never shows over a
   *  narrow window, where the dock is a sheet. */
  overview?: boolean;
  onHideOverview?: () => void;
  /** This chat's pull requests, listed on the Overview card. */
  pullRequests?: SessionPullRequest[];
  onOpenPullRequest?: (number: number) => void;
  children: (pane: DockPaneId) => React.ReactNode;
};

const RESIZE_STEP = 16;

/**
 * Narrowest dock that still fits the active tab's inline label.
 *
 * Room arithmetic for the header row: each icon-only tab is a 13px icon plus
 * 2×6px of padding ≈ 25px, so eight of them with seven 2px gaps and the
 * tablist's own 2×2px padding and 2×1px border come to ≈ 220px. Beside it the
 * header keeps two 28px buttons, the 8px gaps between them and 2×8px of
 * `px-2` ≈ 90px. The active label adds its 6px gap plus roughly 6px per
 * character of the longest label ("Transcript") ≈ 66px, which only clears at
 * ≈ 376px — so this sits above that with margin: at the 440px default width
 * the label sits comfortably inside the strip, and at the 320px minimum the
 * strip stays icon-only rather than spilling past its own border.
 */
export const DOCK_TAB_LABEL_MIN_WIDTH = 400;

// The badge helpers live with the layout so the Overview card can share them
// without importing this module back.
export { DOCK_BADGE_MAX, dockBadgeText } from "../dockLayout";

export function SessionDock({ state, panes, availableWidth, sheet, concealed = false, onAction, onConnectFolder, hiddenPanes = [], onAddPane, overview = false, onHideOverview, pullRequests, onOpenPullRequest, children }: SessionDockProps) {
  // `panes` is every pane, so a body never unmounts because its tab was
  // hidden; the strip draws only the ones this chat shows.
  const hiddenIds = new Set(hiddenPanes.map(pane => pane.id));
  const strip = panes.filter(pane => !hiddenIds.has(pane.id));
  const dockId = useId();
  const dragging = useRef(false);
  // Expanded means the dock is `flex-1` — the whole split, always wider than
  // the threshold — so the label rides along with it.
  // The stored width is a preference, not a guarantee: the window may have
  // shrunk, or been zoomed, since it was dragged. Split mode renders the
  // clamped width so the conversation always keeps its minimum; the sheet
  // overlays instead, bounded by `max-w-full`.
  const width = sheet ? state.width : clampDockWidth(state.width, availableWidth);
  const showActiveLabel = state.expanded || width >= DOCK_TAB_LABEL_MIN_WIDTH;
  const overviewShown = overview && !state.open && !sheet && !concealed;

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const originX = event.clientX;
    const originWidth = width;
    dragging.current = true;
    event.currentTarget.setPointerCapture(event.pointerId);
    const move = (pointer: PointerEvent) =>
      onAction({ type: "set-width", width: originWidth + (originX - pointer.clientX), available: availableWidth });
    const release = () => {
      dragging.current = false;
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", release);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", release);
  };

  const onDividerKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    event.preventDefault();
    const delta = event.key === "ArrowLeft" ? RESIZE_STEP : -RESIZE_STEP;
    onAction({ type: "set-width", width: width + delta, available: availableWidth });
  };

  return (
    <>
      {state.open && !state.expanded && !sheet && !concealed && (
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label="Resize dock"
          aria-valuenow={width}
          aria-valuemin={MIN_DOCK_WIDTH}
          aria-valuemax={clampDockWidth(MAX_DOCK_WIDTH, availableWidth)}
          tabIndex={0}
          onPointerDown={startResize}
          onKeyDown={onDividerKeyDown}
          onDoubleClick={() => onAction({ type: "set-width", width: DEFAULT_DOCK_WIDTH, available: availableWidth })}
          // oxlint-disable-next-line bridge/no-native-title-tooltip -- resize handle: a popup over the divider would sit under the pointer while dragging
          title="Drag to resize · double-click to reset"
          className="group relative z-20 -mr-1.5 w-3 shrink-0 cursor-col-resize"
        >
          {/* The card's own edge marks the split; the line shows while resizing. */}
          <span className="absolute inset-y-2 left-1.5 w-px bg-transparent transition-colors group-hover:bg-ring/60 group-focus-visible:bg-ring" />
        </div>
      )}

      {state.open && sheet && !state.expanded && !concealed && (
        // oxlint-disable-next-line bridge/no-raw-controls -- full-bleed scrim behind the sheet, no control look
        <button
          type="button"
          aria-label="Close dock"
          onClick={() => onAction({ type: "toggle" })}
          className="absolute inset-0 z-20 bg-scrim"
        />
      )}

      {overviewShown && (
        // Floats over the conversation's scroll area, which runs beneath it to
        // the window edge; the wider right pad leaves the scrollbar its lane.
        <div className="pointer-events-none relative z-10 flex shrink-0 items-start py-2 pr-3 *:pointer-events-auto">
          <DockOverview
            panes={panes}
            onOpenPane={pane => onAction({ type: "open-pane", pane })}
            pullRequests={pullRequests}
            onOpenPullRequest={onOpenPullRequest}
            onHide={() => onHideOverview?.()}
          />
        </div>
      )}

      <aside
        aria-label="Dock"
        className={cn(
          // An inset card beside the conversation; flush to the edge as a sheet.
          "flex min-w-0 max-w-full flex-col bg-background",
          // Over the conversation it stays solid, so no chat text shows through.
          sheet ? "border-l border-border" : cn("picture:bg-transparent", state.expanded ? "p-2" : "p-2 pl-0"),
          (concealed || !state.open) && "hidden",
          !concealed && state.open && state.expanded && "flex-1",
          !concealed && state.open && !state.expanded && sheet && "absolute inset-y-0 right-0 z-30 shadow-2xl",
          !concealed && state.open && !state.expanded && !sheet && "shrink-0",
        )}
        style={!concealed && state.open && !state.expanded ? { width } : undefined}
      >
        <div className={cn("relative flex min-h-0 flex-1 flex-col overflow-hidden", !sheet && "rounded-lg border border-border")}>
        {/* A layer of its own: a blur on the card itself would become the frame
            that `fixed` parts inside a pane are placed in. */}
        {!sheet && <div aria-hidden="true" data-dock-glass="" className="pointer-events-none absolute inset-0 hidden picture:block u-picture-glass" />}
        {state.open && !concealed && (
          <div className="relative flex min-h-12 shrink-0 items-center gap-1 border-b border-border px-2 py-1.5">
            {/* A segmented pill: the strip's track, the active pane filled. */}
            <div role="tablist" aria-label="Dock panes" className="flex min-h-8 min-w-0 items-center gap-0.5 overflow-x-auto rounded-control border border-border bg-muted p-0.5">
              {strip.map((pane, index) => {
                const active = pane.id === state.pane;
                const Icon = pane.icon;
                // The chord follows DOCK_PANES, not the strip order: a pane
                // drawn first must not borrow the first pane's digit.
                const chord = dockPaneChord(pane.id);
                const badge = pane.available && pane.badge ? pane.badge : 0;
                return (
                  <Tip key={pane.id} label={`${pane.label}${badge > DOCK_BADGE_MAX ? ` (${badge})` : ""}${chord ? `  ${formatShortcut({ meta: true, alt: true }, chord)}` : ""}${pane.available ? "" : ` — ${pane.unavailableReason ?? "unavailable"}`}`}>
                  <Button
                    variant="quiet"
                    // A square tab holds an icon and nothing else: a label or a
                    // count needs a tab that grows, or it spills over its neighbours.
                    size={(active && showActiveLabel) || badge ? "xs" : "icon-xs"}
                    role="tab"
                    id={`${dockId}-tab-${pane.id}`}
                    aria-controls={`${dockId}-pane-${pane.id}`}
                    tabIndex={active ? 0 : -1}
                    aria-selected={active}
                    aria-label={pane.label}
                    onClick={() => onAction({ type: "open-pane", pane: pane.id })}
                    onKeyDown={event => {
                      let next = index;
                      if (event.key === "ArrowRight") next = (index + 1) % strip.length;
                      else if (event.key === "ArrowLeft") next = (index - 1 + strip.length) % strip.length;
                      else if (event.key === "Home") next = 0;
                      else if (event.key === "End") next = strip.length - 1;
                      else return;
                      event.preventDefault();
                      onAction({ type: "open-pane", pane: strip[next].id });
                      document.getElementById(`${dockId}-tab-${strip[next].id}`)?.focus();
                    }}
                  >
                    {/* Unavailable panes stay reachable (they explain why) but recede. */}
                    <Icon size={13} strokeWidth={1.7} aria-hidden="true" className={!pane.available && !active ? "opacity-40" : undefined} />
                    {active && showActiveLabel && <span className="min-w-0 truncate pr-0.5">{pane.label}</span>}
                    {!!badge && (
                      <span className="rounded-full bg-accent px-1 font-mono text-caption leading-4 tabular-nums text-muted-foreground">{dockBadgeText(badge)}</span>
                    )}
                    {pane.alert && pane.available && (
                      <span data-testid={`dock-alert-${pane.id}`} className="mission-live-accent pointer-events-none absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full bg-warning" />
                    )}
                  </Button>
                  </Tip>
                );
              })}
            </div>

            {onAddPane && hiddenPanes.length > 0 && <AddPaneMenu panes={hiddenPanes} onAdd={onAddPane} />}

            <span className="ml-auto" />

            <Button
              variant="quiet"
              size="icon-xs"
              onClick={() => onAction({ type: "toggle-expanded" })}
              aria-pressed={state.expanded}
              aria-label={state.expanded ? "Restore dock" : "Expand dock"}
              tooltip={`${state.expanded ? "Restore" : "Expand"}  ${formatShortcut({ meta: true, alt: true }, "↩")}`}
            >
              {state.expanded
                ? <Minimize2 strokeWidth={1.8} aria-hidden="true" />
                : <Maximize2 strokeWidth={1.8} aria-hidden="true" />}
            </Button>
            <Button
              variant="quiet"
              size="icon-xs"
              onClick={() => onAction({ type: "toggle" })}
              aria-label="Close dock"
              tooltip={`Close dock  ${formatShortcut({ meta: true, alt: true }, "0")}`}
            >
              <X strokeWidth={1.8} aria-hidden="true" />
            </Button>
          </div>
        )}

        {/* The pane container outlives every mode switch. Hidden while the dock
            is collapsed or concealed, but the visited panes inside keep their
            nodes — a UI toggle never tears one down. */}
        <div className={cn("relative min-h-0 flex-1 overflow-hidden", (!state.open || concealed) && "hidden")}>
          {panes.map(pane =>
            state.visited.includes(pane.id) ? (
              <div key={pane.id} id={`${dockId}-pane-${pane.id}`} role="tabpanel" aria-label={pane.label} className={cn("h-full", pane.id !== state.pane && "hidden")}>
                {pane.available ? children(pane.id) : (
                  <PaneState icon={FolderGit2} title={`${pane.label} is unavailable`} action={onConnectFolder && (
                      <Button variant="outline" size="sm" onClick={onConnectFolder}>
                        Connect a folder
                      </Button>
                    )}>{pane.unavailableReason ?? "Connect a project folder to use this inspector."}</PaneState>
                )}
              </div>
            ) : null,
          )}
        </div>
        </div>
      </aside>
    </>
  );
}

/** The panes this chat does not show, one click away. Picking one keeps it on
 *  this chat's strip from then on. */
function AddPaneMenu({ panes, onAdd }: { panes: DockPaneDescriptor[]; onAdd: (pane: DockPaneId) => void }) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: 260, height: 44 + panes.length * 40 });
  return (
    <>
      <Button
        ref={menu.triggerRef}
        variant="quiet"
        size="icon-xs"
        onClick={menu.toggle}
        aria-haspopup="menu"
        aria-expanded={menu.open}
        aria-label="Add a pane to this chat"
        tooltip="Add a pane to this chat"
      >
        <Plus strokeWidth={1.8} aria-hidden="true" />
      </Button>
      <MenuPanel controller={menu} label="Add a pane to this chat" className="w-[260px]">
        <p className="px-2 pb-1 pt-1 text-caption font-medium text-faint">Add to this chat</p>
        {panes.map(pane => {
          const Icon = pane.icon;
          return (
            <Tip key={pane.id} label={pane.available ? undefined : pane.unavailableReason}>
              <RowButton role="menuitem" onClick={() => { menu.close(); onAdd(pane.id); }}>
                <Icon size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{pane.label}</span>
                {!pane.available && <span className="shrink-0 text-caption text-muted-foreground">Unavailable here</span>}
              </RowButton>
            </Tip>
          );
        })}
      </MenuPanel>
    </>
  );
}
