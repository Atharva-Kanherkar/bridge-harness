// The model list at the top of the model picker: a rail of favorites and providers,
// one provider's models at a time, and a search across all of them.

import { useState, type KeyboardEvent as ReactKeyboardEvent, type Ref, type RefObject } from "react";
import { Check, Plus, RefreshCw, Search, Star } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { RowButton } from "@/components/ui/row";
import { SkeletonRows } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";
import { useResetOnChange } from "../useResetOnChange";
import { friendlyError } from "../errors";
import { isModelFavorite, useModelFavorites, type ModelFavorite } from "../modelFavorites";
import { cleanModelLabel } from "../modelLabels";
import type { AccountChoice } from "../providerAccounts";
import type { AdapterDescriptor, Harness, ModelOption } from "../types";
import { HarnessMark } from "./harnessMarks";

/** Rail entries that are not providers. Harness ids are plain words, so
 *  neither can collide with one. */
const FAVORITES = "@favorites";
const SETUP = "@setup";

export type ModelChoice = { harness: Harness; model: string | null; account: string | null };

type ListRow = { adapter: AdapterDescriptor; account: string | null; accountName: string | null; option: ModelOption };
type ListGroup = { key: string; label: string; header: boolean; rows: ListRow[] };

/** Why a harness cannot be picked, in its adapter's words when it gave some. */
function unavailableNote(adapter: AdapterDescriptor): string {
  return adapter.unavailableReason ? friendlyError(adapter.unavailableReason, "unavailable") : "Not available yet.";
}

export function ModelListPanel({ adapters, accounts, active, roleLabel, query, onQueryChange, onPick, onRefresh, onSetUp, restartNote, busy, loading, height, searchRef }: {
  adapters: AdapterDescriptor[];
  accounts: readonly AccountChoice[];
  active: ModelChoice;
  roleLabel: string;
  query: string;
  onQueryChange: (query: string) => void;
  onPick: (choice: ModelChoice) => void;
  onRefresh?: () => Promise<void> | void;
  /** Opens where providers are installed and signed in. */
  onSetUp?: () => void;
  /** Says that a pick restarts the chat's session. */
  restartNote: boolean;
  /** A pick is on its way to the host, which takes no second one meanwhile. */
  busy: boolean;
  loading: boolean;
  height: number;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  const [favorites, toggleFavorite] = useModelFavorites();
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);

  const accountsOf = (adapter: AdapterDescriptor) => accounts.filter(choice => choice.harness === adapter.id);
  const isActive = (row: ListRow) => row.adapter.id === active.harness && row.account === active.account && (row.option.id ? row.option.id === active.model : !active.model);
  const groupsOf = (adapter: AdapterDescriptor): ListGroup[] => {
    const catalog: ModelOption[] = adapter.models.length ? adapter.models : [{ id: "", label: "Default", tier: "fast", defaultForTier: true }];
    const extra = accountsOf(adapter);
    return [null, ...extra].map(choice => ({
      key: `${adapter.id}:${choice?.id ?? ""}`,
      label: choice ? `${adapter.label} · ${choice.label}` : adapter.label,
      header: extra.length > 0,
      rows: catalog.map(option => ({ adapter, account: choice?.id ?? null, accountName: null, option })),
    }));
  };
  // A favorite whose model or account is gone is skipped rather than drawn as
  // a dead row.
  const favoriteRows: ListRow[] = favorites.flatMap(favorite => {
    const adapter = adapters.find(item => item.id === favorite.harness);
    const option = adapter?.models.find(item => item.id === favorite.model);
    const choice = favorite.account ? accounts.find(item => item.harness === favorite.harness && item.id === favorite.account) : null;
    if (!adapter || !option || (favorite.account && !choice)) return [];
    return [{ adapter, account: favorite.account, accountName: choice?.label ?? null, option }];
  });
  const [chosenTab, setChosenTab] = useState(favoriteRows.length > 0 ? FAVORITES : active.harness as string);
  // A pick from a search, or a reset, can land on another provider: follow it,
  // so the picked model stays in view. Favorites always list it.
  useResetOnChange([active.harness, active.model, active.account], () => {
    if (chosenTab !== FAVORITES || !favoriteRows.length) setChosenTab(active.harness);
  });

  // The chat's own provider keeps its mark even when it cannot start.
  const ready = adapters.filter(adapter => adapter.available || adapter.id === active.harness);
  const unready = adapters.filter(adapter => !adapter.available);
  const rail = [
    { id: FAVORITES, label: "Favorites", icon: <Star aria-hidden="true" className={cn(favoriteRows.length > 0 && "fill-current")} /> },
    ...ready.map(adapter => ({ id: adapter.id as string, label: adapter.label, icon: <HarnessMark harness={adapter.id} size={16} className={adapter.available ? undefined : "opacity-40"} /> })),
    ...(unready.length ? [{ id: SETUP, label: `${unready.length} more ${unready.length === 1 ? "needs" : "need"} setup`, icon: <Plus aria-hidden="true" /> }] : []),
  ];
  const tab = rail.some(item => item.id === chosenTab) ? chosenTab : FAVORITES;

  const words = query.trim().toLowerCase();
  const matches = (label: string) => cleanModelLabel(label).toLowerCase().includes(words);
  const activeRow = ready.flatMap(groupsOf).flatMap(group => group.rows).find(isActive);
  const favoritesGroup: ListGroup = {
    key: FAVORITES, label: "Favorites", header: false,
    rows: activeRow && !favoriteRows.some(isActive)
      ? [{ ...activeRow, accountName: accounts.find(choice => choice.harness === active.harness && choice.id === active.account)?.label ?? null }, ...favoriteRows]
      : favoriteRows,
  };
  const shownAdapter = ready.find(adapter => adapter.id === tab);
  const groups = words
    ? ready.flatMap(groupsOf)
      .map(group => matches(group.label) ? group : { ...group, rows: group.rows.filter(row => matches(row.option.label)) })
      .filter(group => group.rows.length > 0)
    : tab === FAVORITES ? (favoriteRows.length ? [favoritesGroup] : [])
    : shownAdapter ? groupsOf(shownAdapter) : [];
  const setup = words
    ? unready.filter(adapter => matches(adapter.label) || adapter.models.some(option => matches(option.label)))
    : tab === SETUP ? unready
    : shownAdapter && !shownAdapter.available ? [shownAdapter] : [];

  const showTab = (next: string) => { setChosenTab(next); onQueryChange(""); };
  const refresh = () => {
    setRefreshing(true);
    setRefreshError(null);
    void Promise.resolve().then(onRefresh).catch(() => setRefreshError("Could not refresh models. Try again.")).finally(() => setRefreshing(false));
  };

  // Rail marks and rows carry a roving tabindex: arrows move within a column,
  // and Tab (the picker's own handler) moves between them.
  const onRailKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const marks = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-rail]")];
    const index = marks.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? (index + 1) % marks.length
      : event.key === "ArrowUp" ? (index - 1 + marks.length) % marks.length
      : event.key === "Home" ? 0
      : event.key === "End" ? marks.length - 1
      : null;
    if (next !== null) {
      event.preventDefault();
      marks[next].focus();
      showTab(marks[next].dataset.rail!);
    } else if (event.key === "ArrowRight" || event.key === "Enter") {
      event.preventDefault();
      const rows = [...event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>("[data-model-row]:not(:disabled)")];
      (rows.find(row => row.getAttribute("aria-selected") === "true") ?? rows[0] ?? searchRef.current)?.focus();
    }
  };
  const onListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const rows = [...event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-model-row]:not(:disabled)")];
    if (event.target === searchRef.current) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        (rows.find(row => row.getAttribute("aria-selected") === "true") ?? rows[0])?.focus();
      } else if (event.key === "Enter") {
        // Never let Enter reach the composer's form: it would send the draft.
        event.preventDefault();
        if (words) rows[0]?.click();
      }
      return;
    }
    const index = rows.indexOf(event.target as HTMLButtonElement);
    if (index < 0) return;
    const next = event.key === "ArrowDown" ? rows[Math.min(rows.length - 1, index + 1)]
      : event.key === "ArrowUp" ? (index === 0 ? searchRef.current : rows[index - 1])
      : event.key === "Home" ? rows[0]
      : event.key === "End" ? rows[rows.length - 1]
      : event.key === "ArrowLeft" ? event.currentTarget.parentElement!.querySelector<HTMLButtonElement>('[data-rail][tabindex="0"]')
      : null;
    if (next) { event.preventDefault(); next.focus(); }
    else if (event.key === "Enter") { event.preventDefault(); rows[index].click(); }
  };

  const renderRow = (row: ListRow) => {
    const { adapter, account, accountName, option } = row;
    const selected = isActive(row);
    const label = cleanModelLabel(option.label);
    // The fallback "Default" row has no catalog id to remember, so no star.
    const favorite: ModelFavorite | null = option.id ? { harness: adapter.id, model: option.id, account } : null;
    const starred = !!favorite && isModelFavorite(favorites, favorite);
    return <div key={`${adapter.id}:${account ?? ""}:${option.id || "default"}`} className="group/row relative">
      <RowButton
        ref={selected ? scrollIntoList : undefined}
        role="option" aria-selected={selected} tabIndex={-1} data-model-row="" tone="selection"
        disabled={!adapter.available || option.available === false || option.compatible === false}
        onClick={() => onPick({ harness: adapter.id as Harness, model: option.id || null, account })}
      ><span className={cn("flex min-w-0 flex-1 items-center gap-2.5", favorite && "pr-7", selected && "font-medium")}>
        <HarnessMark harness={adapter.id} size={14} className="shrink-0" />
        <span className="min-w-0 truncate">{label}</span>
        {accountName && <span className="min-w-0 shrink truncate text-caption font-normal text-faint">{accountName}</span>}
        {option.lifecycle === "preview" && <span className="shrink-0 rounded-full border border-border px-1.5 py-0.5 font-mono text-caption font-medium text-muted-foreground">preview</span>}
        {selected && <Check size={13} strokeWidth={2.2} aria-hidden="true" className="ml-auto shrink-0" />}
      </span></RowButton>
      {favorite && <span className={cn("absolute right-1 top-1/2 -translate-y-1/2", !starred && "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100")}><Button
        variant="ghost" size="icon-compact" tabIndex={-1} aria-pressed={starred}
        aria-label={starred ? `Remove ${label} from favorites` : `Add ${label} to favorites`}
        tooltip={starred ? "Remove from favorites" : "Add to favorites"}
        onClick={() => toggleFavorite(favorite)}
      ><Star aria-hidden="true" className={starred ? "fill-current" : undefined} /></Button></span>}
    </div>;
  };

  return <div data-testid="model-list" className="flex" style={{ height }}>
    <div role="toolbar" aria-label="Providers" aria-orientation="vertical" className="flex w-11 shrink-0 flex-col items-center gap-1 overflow-y-auto border-r border-border py-1.5" onKeyDown={onRailKeyDown}>
      {rail.map(item => {
        const lit = !words && item.id === tab;
        return <Button
          key={item.id} variant="ghost" size="icon" data-rail={item.id}
          tabIndex={item.id === tab ? 0 : -1} aria-label={item.label} aria-current={lit || undefined}
          tooltip={item.label} className={cn("shrink-0", item.id === SETUP && "mt-auto")} onClick={() => showTab(item.id)}
        >{item.icon}</Button>;
      })}
    </div>
    <div className="flex min-w-0 flex-1 flex-col" onKeyDown={onListKeyDown}>
      <div className="flex h-10 shrink-0 items-center gap-2 border-b border-border pl-3 pr-1.5 text-ui">
        <Search size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <Input
          unstyled size="bare" ref={searchRef as Ref<HTMLInputElement>} type="text" className="min-w-0 flex-1" value={query}
          onChange={event => onQueryChange(event.target.value)} placeholder="Search models" aria-label="Search models"
        />
        {onRefresh && <Button variant="ghost" size="icon-compact" disabled={refreshing} loading={refreshing} aria-label="Refresh model catalogues" tooltip="Refresh model catalogues" onClick={refresh}><RefreshCw aria-hidden="true" /></Button>}
      </div>
      {refreshError && <p role="alert" className="shrink-0 px-3 pt-2 text-caption text-destructive">{refreshError}</p>}
      <div role="listbox" aria-label={`${roleLabel} models`} aria-busy={busy || loading || undefined} className={cn("relative min-h-0 flex-1 overflow-y-auto p-1.5", busy && "cursor-progress")}>
        {loading ? <SkeletonRows label="Loading models" rows={4} meta={false} framed={false} density="menu" /> : <>
          {groups.map((group, index) => <div key={group.key} role="group" aria-label={group.label} className={index > 0 && group.header ? "mt-1.5" : undefined}>
            {group.header && <div aria-hidden="true" className="truncate px-2 pb-1 pt-0.5 text-caption text-muted-foreground">{group.label}</div>}
            {group.rows.map(renderRow)}
          </div>)}
          {setup.map(adapter => <div key={adapter.id} className="flex items-center gap-2.5 py-1.5 pl-2 pr-1">
            <HarnessMark harness={adapter.id} size={14} className="shrink-0 opacity-60" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-ui text-foreground">{adapter.label}</p>
              <p data-testid={`model-picker-reason-${adapter.id}`} className="break-words text-caption text-muted-foreground">{unavailableNote(adapter)}</p>
            </div>
            {onSetUp && <Button size="compact" variant="outline" aria-label={`Set up ${adapter.label}`} onClick={onSetUp}>Set up</Button>}
          </div>)}
          {!groups.length && !setup.length && <p className="px-2 py-1.5 text-meta leading-5 text-muted-foreground">
            {words ? "No models match this search." : "No favorites yet. Star a model to keep it here."}
          </p>}
        </>}
      </div>
      {restartNote && <p className="shrink-0 px-3 pb-2 pt-1 text-caption text-muted-foreground">Switching restarts the session, keeps history.</p>}
    </div>
  </div>;
}

/** The chat's own row is in view as its list appears, and only then. */
function scrollIntoList(row: HTMLButtonElement | null) {
  row?.scrollIntoView?.({ block: "nearest" });
}
