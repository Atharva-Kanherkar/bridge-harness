import type { ReactNode } from "react";
import { Check, Maximize2, Minimize2, Monitor, MoreHorizontal, PanelLeft, PanelRight, Search, Settings2, Square } from "lucide-react";
import { APP_GLYPHS } from "../apps/registry";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import type { DockPaneId } from "../dockLayout";
import type { DockPaneDescriptor } from "./SessionDock";
import { formatShortcut } from "@/lib/platform";
import type { TrailSummary } from "@/protocol/generated/protocol";
import { TrailPeek } from "./trails/TrailPeek";

export type SessionToolbarProps = {
  title: string;
  trail?: TrailSummary;
  onOpenTrail?: (trailId: string) => void;
  onAddToTrail?: () => void;
  projectName?: string;
  sourceBadge?: string;
  modelControl?: ReactNode;
  tierLabel?: string | null;
  actions?: ReactNode;
  center?: ReactNode;
  leading?: ReactNode;
  sidebarHidden?: boolean;
  navOpen?: boolean;
  onOpenNav?: () => void;
  dockOpen: boolean;
  overviewOpen?: boolean;
  onToggleDock: () => void;
  dockPanes?: DockPaneDescriptor[];
  activePane?: DockPaneId;
  onOpenPane?: (pane: DockPaneId) => void;
  browserOpen: boolean;
  onToggleBrowser: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onOpenRouterSettings?: () => void;
  onToggleRecall?: () => void;
  recallOpen?: boolean;
  onEnd?: () => void;
  busy?: boolean;
};

const MENU_WIDTH = 208;
const MENU_HEIGHT_ESTIMATE = 316;
const OVERFLOW_PANE_IDS: readonly DockPaneId[] = ["changes", "code", "terminal", "browser", "device", "transcript", "tasks"];

export function SessionToolbar({
  title,
  trail,
  onOpenTrail,
  onAddToTrail,
  projectName,
  sourceBadge,
  modelControl,
  tierLabel,
  actions,
  center,
  leading,
  sidebarHidden = false,
  navOpen = false,
  onOpenNav,
  dockOpen,
  overviewOpen = false,
  onToggleDock,
  dockPanes,
  activePane,
  onOpenPane,
  browserOpen,
  onToggleBrowser,
  fullscreen,
  onToggleFullscreen,
  onOpenRouterSettings,
  onToggleRecall,
  recallOpen = false,
  onEnd,
  busy = false,
}: SessionToolbarProps) {
  const menu = useMenuPanel<HTMLButtonElement>({ width: MENU_WIDTH, height: MENU_HEIGHT_ESTIMATE });
  const overflowPanes = dockPanes?.filter(pane => OVERFLOW_PANE_IDS.includes(pane.id)) ?? [];
  const paneAlert = dockPanes?.some(pane => !OVERFLOW_PANE_IDS.includes(pane.id) && pane.available && pane.alert) ?? false;
  const overflowAlert = overflowPanes.some(pane => pane.available && pane.alert);
  const overflowBadge = overflowPanes.some(pane => pane.available && !!pane.badge && !pane.alert);

  return (
    <div
      className={cn(
        "@container/toolbar relative flex h-11 shrink-0 select-none items-center gap-2 border-b border-border pr-4 sm:pr-6",
        sidebarHidden ? "u-traffic-inset pl-24" : "pl-4 sm:pl-6",
      )}
      data-tauri-drag-region="deep"
    >
      {leading && <div className="hidden shrink-0 items-center gap-0.5 sm:flex">{leading}</div>}

      {onOpenNav && (
        <Button
          variant="quiet"
          size="icon-sm"
          onClick={onOpenNav}
          className="sm:hidden"
          aria-label="Open navigation"
          aria-expanded={navOpen}
        >
          <PanelLeft size={16} strokeWidth={1.7} aria-hidden="true" />
        </Button>
      )}

      <Tip label={projectName ? `${projectName} / ${title}` : title} side="bottom"><div className="min-w-12 flex-1">
        <h1 className="truncate text-ui font-semibold leading-4 text-foreground">{title}</h1>
        {projectName && <p className="truncate text-caption leading-4 text-muted-foreground">{projectName}</p>}
      </div></Tip>

      {center && (
        <div className="hidden shrink-0 items-center justify-center gap-2 @min-[540px]/toolbar:flex">
          {center}
        </div>
      )}

      {trail && onOpenTrail && (
        <TrailPeek
          trail={trail}
          onOpen={onOpenTrail}
          side="bottom"
          align="end"
          trigger={<Button
            variant="secondary"
            size="2xs"
            onClick={() => onOpenTrail(trail.id)}
            aria-label={`Open trail ${trail.title}`}
            data-testid="trail-chip"
            className="hidden min-w-0 max-w-[220px] shrink @min-[620px]/toolbar:inline-flex"
          >
            <APP_GLYPHS.trails aria-hidden="true" />
            <span className="truncate">{trail.title}</span>
          </Button>}
        />
      )}

      {sourceBadge && <Tip label={sourceBadge}><span data-testid="import-source-badge" className="hidden max-w-[260px] min-w-0 truncate rounded-full border border-border px-2 py-0.5 font-mono text-caption font-medium text-muted-foreground @min-[620px]/toolbar:inline">{sourceBadge}</span></Tip>}

      {(modelControl || tierLabel) && (
        <div className="hidden shrink-0 items-center gap-2 @min-[900px]/toolbar:flex">
          {modelControl}
          {tierLabel && (
            <Tip label={tierLabel}><span
              className="max-w-[260px] truncate text-caption text-muted-foreground"
              data-testid="tier-label"
            >
              {tierLabel}
            </span></Tip>
          )}
        </div>
      )}

      <span className="mx-0.5 h-4 w-px shrink-0 bg-border" aria-hidden="true" />

      <div className="flex shrink-0 items-center gap-0.5 rounded-lg p-0.5">
        <Tip label="Dock" shortcut={formatShortcut({ meta: true, alt: true }, "0")} side="bottom"><Button
          variant="quiet"
          size="icon-xs"
          onClick={onToggleDock}
          aria-pressed={dockOpen}
          aria-label="Toggle dock"
        >
          <PanelRight size={15} strokeWidth={1.8} aria-hidden="true" />
          {paneAlert && !dockOpen && !overviewOpen && (
            <span data-testid="dock-alert-toggle" className="mission-live-accent pointer-events-none absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full bg-warning" />
          )}
        </Button></Tip>

        {onToggleRecall && (
          <Button
            variant="quiet"
            size="icon-xs"
            onClick={onToggleRecall}
            aria-pressed={recallOpen}
            aria-label="Search this chat"
            tooltip="Search this chat"
            tooltipSide="bottom"
          >
            <Search size={15} strokeWidth={1.8} aria-hidden="true" />
          </Button>
        )}

        <Button
          ref={menu.triggerRef}
          variant="quiet"
          size="icon-xs"
          onClick={menu.toggle}
          aria-expanded={menu.open}
          aria-haspopup="menu"
          aria-label="Session actions"
          tooltip="Session actions"
          tooltipSide="bottom"
        >
          <MoreHorizontal size={15} strokeWidth={1.8} aria-hidden="true" />
          {overflowAlert && (
            <span data-testid="dock-alert-overflow" className="mission-live-accent pointer-events-none absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full bg-warning" />
          )}
          {!overflowAlert && overflowBadge && (
            <span className="pointer-events-none absolute right-1.5 top-1.5 h-[5px] w-[5px] rounded-full bg-muted-foreground/70" />
          )}
        </Button>
      </div>

      {actions && <div className="flex shrink-0 items-center gap-1.5">{actions}</div>}

      <MenuPanel controller={menu} label="Session actions">
        {overflowPanes.map(pane => {
          const Icon = pane.icon;
          const chordIndex = (dockPanes?.findIndex(item => item.id === pane.id) ?? 0) + 1;
          const shortcut = <span className="shrink-0 font-mono text-micro text-muted-foreground">{formatShortcut({ meta: true, alt: true }, String(chordIndex))}</span>;
          const mark = (
            <span className="relative inline-flex shrink-0">
              <Icon size={13} strokeWidth={1.7} className={cn("text-muted-foreground", !pane.available && "opacity-40")} aria-hidden="true" />
              {pane.alert && pane.available && (
                <span data-testid={`dock-alert-rail-${pane.id}`} className="mission-live-accent pointer-events-none absolute -right-0.5 -top-0.5 h-[5px] w-[5px] rounded-full bg-warning" />
              )}
            </span>
          );
          if (pane.id === "browser") {
            return (
              <MenuItem
                key={pane.id}
                role="menuitemcheckbox"
                checked={browserOpen}
                label={pane.label}
                leading={mark}
                trailing={browserOpen ? <Check size={12} strokeWidth={2.2} aria-hidden="true" /> : shortcut}
                onClick={() => { onToggleBrowser(); menu.close(); }}
              />
            );
          }
          return (
            <MenuItem
              key={pane.id}
              role="menuitemcheckbox"
              checked={dockOpen && pane.id === activePane}
              label={pane.label}
              leading={mark}
              trailing={dockOpen && pane.id === activePane ? <Check size={12} strokeWidth={2.2} aria-hidden="true" /> : shortcut}
              onClick={() => { onOpenPane?.(pane.id); menu.close(); }}
            />
          );
        })}
        {overflowPanes.length === 0 && (
          <MenuItem
            role="menuitemcheckbox"
            checked={browserOpen}
            label="Browser"
            leading={<Monitor size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
            trailing={browserOpen ? <Check size={12} strokeWidth={2.2} aria-hidden="true" /> : undefined}
            onClick={() => { onToggleBrowser(); menu.close(); }}
          />
        )}
        {overflowPanes.length > 0 && <MenuSeparator />}
        {onAddToTrail && !trail && (
          <MenuItem
            label="Add to trail…"
            leading={<APP_GLYPHS.trails size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
            onClick={() => { onAddToTrail(); menu.close(); }}
          />
        )}
        <MenuItem
          role="menuitemcheckbox"
          checked={fullscreen}
          label={fullscreen ? "Exit fullscreen" : "Fullscreen"}
          leading={fullscreen
            ? <Minimize2 size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            : <Maximize2 size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
          trailing={<span className="shrink-0 font-mono text-micro text-muted-foreground">{formatShortcut({ meta: true, alt: true }, "F")}</span>}
          onClick={() => { onToggleFullscreen(); menu.close(); }}
        />
        {onOpenRouterSettings && (
          <MenuItem
            label="Learning router"
            leading={<Settings2 size={13} strokeWidth={1.7} className="shrink-0 text-muted-foreground" aria-hidden="true" />}
            onClick={() => { onOpenRouterSettings(); menu.close(); }}
          />
        )}
        {onEnd && (
          <>
            <MenuSeparator />
            <MenuItem
              label="End session"
              destructive
              disabled={busy}
              leading={<Square size={12} strokeWidth={1.9} className="shrink-0" aria-hidden="true" />}
              onClick={() => { onEnd(); menu.close(); }}
            />
          </>
        )}
      </MenuPanel>
    </div>
  );
}
