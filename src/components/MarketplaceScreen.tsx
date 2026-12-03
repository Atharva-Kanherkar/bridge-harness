import { SCREEN_CONTENT, SCREEN_PADDING_X, ScreenHeading } from "./ui/screen";
import { cn } from "@/lib/utils";
import { Skeleton, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, ChevronLeft, ChevronRight, ExternalLink, Package, RefreshCw, Search, ShieldCheck, SlidersHorizontal, Unplug, X } from "lucide-react";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { applyAppAuthStates, authenticationLabel, categoryLabel, compatibilityLabels, failedVariants, groupMarketplaceServices, installVariants, isUnnamedService, MARKETPLACE_ALIASES, serviceCategory, servicePopularity, verifiedBrandLogoUrl, type MarketplaceService } from "../marketplace";
import type { MarketplaceAction, MarketplaceActionResult, MarketplaceAppAuthState, MarketplaceCatalog, MarketplaceProvider, MarketplaceVariant } from "../types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group";
import { RowButton } from "@/components/ui/row";
import { Segmented, SegmentedGroup, SegmentedItem } from "@/components/ui/segmented";
import { SkillMarketplace } from "./SkillMarketplace";
import { StoreApps } from "./StoreApps";
import type { AppKey } from "../apps/registry";
import { useResetOnChange } from "../useResetOnChange";

type InstallTarget = MarketplaceProvider | "both";
type CatalogScope = "public" | "personal";
type PluginView = "installed" | "featured" | "all";

const PAGE_SIZE = 24;
const FEATURED_LIMIT = 12;
const PLUGIN_VIEWS: PluginView[] = ["installed", "featured", "all"];

function pluginViewLabel(view: PluginView): string {
  return view === "all" ? "All" : view === "featured" ? "Featured" : "Installed";
}

function providerLabel(provider: MarketplaceProvider): string {
  return provider === "codex" ? "Codex" : "Claude Code";
}

function serviceScope(service: MarketplaceService): CatalogScope {
  const values = service.variants.flatMap(variant => [
    variant.marketplace,
    typeof variant.providerMetadata.visibility === "string" ? variant.providerMetadata.visibility : null,
    typeof variant.providerMetadata.scope === "string" ? variant.providerMetadata.scope : null,
  ]).filter((value): value is string => !!value).map(value => value.toLowerCase());
  return values.some(value => value === "personal" || value === "private" || value === "local") ? "personal" : "public";
}

function serviceSourceUrl(service: MarketplaceService): string | null {
  const source = service.variants.find(variant => variant.source || variant.repository);
  return source?.repository?.startsWith("http") ? source.repository : source?.source?.startsWith("http") ? source.source : null;
}

// One restrained tile for every plugin. Identity comes from the vendor's own
// logo — or its initials — not from a rotating set of brand gradients.
function ServiceIcon({ service, size = "md" }: { service: MarketplaceService; size?: "sm" | "md" | "lg" }) {
  const [failedIcons, setFailedIcons] = useState<string[]>([]);
  const initials = service.name.trim().split(/\s+/).slice(0, 2).map(word => word[0]).join("").toUpperCase() || "P";
  const icon = [service.variants.find(variant => variant.iconDataUrl)?.iconDataUrl, verifiedBrandLogoUrl(service)]
    .find(candidate => candidate && !failedIcons.includes(candidate));
  const dimensions = size === "sm" ? "h-8 w-8" : size === "lg" ? "h-12 w-12" : "h-9 w-9";
  const rounding = size === "lg" ? "rounded-panel" : "rounded-lg";
  const text = size === "sm" ? "text-caption" : size === "lg" ? "text-lg" : "text-ui";
  if (icon) return <span className={`inline-flex shrink-0 items-center justify-center overflow-hidden ${rounding} border border-border bg-muted p-1.5 ${dimensions}`} aria-hidden="true"><img src={icon} alt="" referrerPolicy="no-referrer" onError={() => setFailedIcons(current => current.includes(icon) ? current : [...current, icon])} className="h-full w-full object-contain" /></span>;
  return <span className={`inline-flex shrink-0 items-center justify-center ${rounding} border border-border bg-accent font-display font-semibold text-foreground ${dimensions} ${text}`} aria-hidden="true">{initials}</span>;
}

function Status({ variant }: { variant: MarketplaceVariant }) {
  const auth = authenticationLabel(variant.authenticationState);
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-caption text-muted-foreground">
    <span className="inline-flex items-center gap-1.5">
      <span className={`h-1.5 w-1.5 rounded-full ${variant.installed ? "bg-success" : "bg-muted-foreground/40"}`} />
      {variant.installed ? "Installed" : "Available"}
    </span>
    <span>{variant.enabled ? "Enabled" : "Disabled"}</span>
    {auth && <span className={auth === "Connected" ? "text-success" : "text-warning"}>{auth}</span>}
  </div>;
}

function actionLabel(action: MarketplaceAction): string {
  if (action === "authenticate") return "Connect";
  return action[0].toUpperCase() + action.slice(1);
}

function ServiceRow({ service, busyKey, onOpen, onInstall }: {
  service: MarketplaceService;
  busyKey: string | null;
  onOpen: () => void;
  onInstall: () => void;
}) {
  const installable = service.variants.some(variant => !variant.installed);
  const working = busyKey === `${service.id}:install`;
  return <article className="group transition-colors hover:bg-accent">
    <div className="flex min-h-18 items-center gap-3.5 px-4 py-3.5">
      <RowButton size="bare" tone="plain" shape="card" className="flex-1" onClick={onOpen}>
        <span className="flex min-w-0 flex-1 items-center gap-3.5">
        <ServiceIcon service={service} />
        <span className="min-w-0 flex-1">
          <span className="flex items-center gap-2">
            <span className="truncate text-ui font-semibold text-foreground">{service.name}</span>
            {service.variants.every(variant => variant.installed) && <Check size={12} className="shrink-0 text-success" aria-label="Installed" />}
          </span>
          <span className="mt-1 line-clamp-2 block text-ui leading-normal text-muted-foreground">{service.description || "Provider plugin for Bridge agents"}</span>
        </span>
        </span>
      </RowButton>
      {installable
        ? <Button size="xs" variant="secondary" loading={working} disabled={!!busyKey} onClick={onInstall}>Install</Button>
        : <ChevronRight size={15} className="shrink-0 text-muted-foreground transition-colors group-hover:text-foreground" aria-hidden="true" />}
    </div>
  </article>;
}

function PluginDetailPage({ service, busyKey, target, results, onBack, onTarget, onInstall, onRetry, onAction }: {
  service: MarketplaceService;
  busyKey: string | null;
  target: InstallTarget;
  results: MarketplaceActionResult[];
  onBack: () => void;
  onTarget: (target: InstallTarget) => void;
  onInstall: () => void;
  onRetry: () => void;
  onAction: (variant: MarketplaceVariant, action: MarketplaceAction) => void;
}) {
  const labels = compatibilityLabels(service);
  const failed = results.filter(result => !result.success);
  const sourceUrl = serviceSourceUrl(service);
  const hasCodex = service.variants.some(variant => variant.provider === "codex");
  const hasClaude = service.variants.some(variant => variant.provider === "claude");
  const installable = service.variants.some(variant => !variant.installed);
  const working = busyKey === `${service.id}:install`;
  const capabilities = [...new Set(service.variants.flatMap(variant => variant.capabilities))];

  return <div className="h-full min-h-0 overflow-y-auto">
    <div className={SCREEN_CONTENT}>
      <Button variant="quiet" size="sm" onClick={onBack} className="-ms-1">
        <ChevronLeft size={14} aria-hidden="true" /> Plugins
      </Button>

      <header className="mt-4 flex flex-wrap items-center gap-4">
        <ServiceIcon service={service} size="lg" />
        <div className="min-w-0 flex-1 basis-48 pt-1">
          <h1 className="font-display text-title font-semibold tracking-tight text-foreground break-words">{service.name}</h1>
          {sourceUrl && <a className="mt-1.5 flex max-w-full items-center gap-1 truncate text-meta text-muted-foreground transition-colors hover:text-foreground" href={sourceUrl} target="_blank" rel="noreferrer"><span className="truncate">{sourceUrl.replace(/^https?:\/\//, "")}</span> <ExternalLink size={10} className="shrink-0" /></a>}
        </div>
        <div className="shrink-0 pt-2">
          {installable
            ? <Button size="sm" loading={working} disabled={!!busyKey} onClick={onInstall}><Package size={13} /> Install</Button>
            : <span className="inline-flex items-center gap-1.5 rounded-full border border-success/30 bg-success/10 px-3 py-1.5 text-caption font-medium text-success"><Check size={12} aria-hidden="true" /> Installed</span>}
        </div>
      </header>

      <div className="mt-5 flex flex-wrap items-center gap-1.5">
        {hasCodex && <Badge variant="secondary" size="sm">Codex</Badge>}
        {hasClaude && <Badge variant="secondary" size="sm">Claude Code</Badge>}
        {labels.map(label => <span key={label} className={`rounded-full border px-2 py-0.5 text-caption ${label === "Separate login required" ? "border-warning/30 bg-warning/10 text-warning" : "border-border text-muted-foreground"}`}>{label}</span>)}
      </div>

      <section className="mt-5">
        <h2 className="text-meta font-medium text-muted-foreground">About</h2>
        <p className="mt-3 text-ui leading-relaxed text-foreground">{service.description || "Provider plugin for Bridge agents"}</p>
        {capabilities.length > 0 && <div className="mt-4 flex flex-wrap gap-1.5">
          {capabilities.map(capability => <span key={capability} className="rounded-full border border-border bg-muted px-2.5 py-1 text-caption text-muted-foreground">{capability}</span>)}
        </div>}
      </section>

      <section className="mt-5">
        <h2 className="text-meta font-medium text-muted-foreground">Providers</h2>
        <div className="mt-3 grid gap-3">
          {service.variants.map(variant => {
            const key = `${service.id}:${variant.provider}`;
            const variantWorking = busyKey === key;
            const nextToggle: MarketplaceAction = variant.enabled ? "disable" : "enable";
            const canToggle = variant.supportedActions.includes(nextToggle);
            const isCodexApp = variant.provider === "codex" && variant.connectorType === "app";
            const canAuthenticate = variant.supportedActions.includes("authenticate") && ((isCodexApp && variant.authenticationState.toLowerCase() !== "connected") || variant.authenticationState.toLowerCase() === "required");
            return <div key={`${variant.provider}:${variant.pluginId}`} className="u-surface rounded-card p-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <div className="mb-1 text-ui font-semibold text-foreground">{providerLabel(variant.provider)} {variant.version && <span className="ml-1 font-mono text-caption font-normal text-muted-foreground">v{variant.version}</span>}</div>
                  <Status variant={variant} />
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {variant.installed && canToggle && <Button size="xs" variant="ghost" loading={variantWorking} disabled={!!busyKey} onClick={() => onAction(variant, nextToggle)}>{actionLabel(nextToggle)}</Button>}
                  {variant.installed && variant.supportedActions.includes("update") && <Button size="xs" variant="ghost" disabled={!!busyKey} onClick={() => onAction(variant, "update")}>Update</Button>}
                  {variant.installed && variant.supportedActions.includes("uninstall") && <Button size="xs" variant="ghost" disabled={!!busyKey} onClick={() => onAction(variant, "uninstall")}>Uninstall</Button>}
                  {variant.installed && canAuthenticate && <Button size="xs" variant="secondary" disabled={!!busyKey} onClick={() => onAction(variant, "authenticate")}><ShieldCheck size={11} /> {isCodexApp ? "Connect" : `Connect ${providerLabel(variant.provider)}`}</Button>}
                </div>
              </div>
            </div>;
          })}
        </div>
      </section>

      {installable && <section className="mt-6">
        <div className="u-surface flex flex-wrap items-center justify-between gap-3 rounded-card p-4">
          <SegmentedGroup label="Install for">
            {(["codex", "claude", "both"] as InstallTarget[]).map(value => {
              const disabled = (value === "codex" && !hasCodex) || (value === "claude" && !hasClaude) || (value === "both" && (!hasCodex || !hasClaude));
              return <SegmentedItem key={value} active={target === value} disabled={disabled} onClick={() => onTarget(value)}>{value === "both" ? "Both" : providerLabel(value)}</SegmentedItem>;
            })}
          </SegmentedGroup>
          <Button size="sm" loading={working} disabled={!!busyKey} onClick={onInstall}><Package size={12} /> Install for {target === "both" ? "both" : providerLabel(target)}</Button>
        </div>
      </section>}

      {!!results.length && <section className="mt-6">
        <div className="u-surface rounded-card p-4 text-caption">
          {results.map(result => <div key={`${result.provider}:${result.pluginId}`} className="flex items-start gap-2 py-1">{result.success ? <Check className="mt-0.5 shrink-0 text-success" size={12} /> : <X className="mt-0.5 shrink-0 text-destructive" size={12} />}<span className="min-w-0 break-words text-muted-foreground"><b className="font-medium text-foreground">{providerLabel(result.provider)}:</b> {result.error ? friendlyError(result.error, `Couldn't ${result.action} it.`) : result.message}</span></div>)}
          {!!failed.length && <Button size="xs" variant="secondary" className="mt-2" disabled={!!busyKey} onClick={onRetry}><RefreshCw size={10} /> Retry failed provider</Button>}
        </div>
      </section>}
    </div>
  </div>;
}

function PluginListSkeleton() {
  return <div data-testid="plugin-catalog-skeleton" className="mt-3">
    <SkeletonRows label="Loading apps" rows={6} lead="tile" />
  </div>;
}

function PluginEmptyState({ title, detail }: { title: string; detail: string }) {
  return <div className="u-surface mt-3.5 flex min-h-44 flex-col items-center justify-center rounded-card px-4 text-center"><Unplug className="mb-2.5 text-muted-foreground" size={22} /><p className="text-ui font-medium text-foreground">{title}</p><p className="mt-1 text-caption text-muted-foreground">{detail}</p></div>;
}

function ServiceList({ services, busyKey, onOpen, onInstall }: {
  services: MarketplaceService[];
  busyKey: string | null;
  onOpen: (service: MarketplaceService) => void;
  onInstall: (service: MarketplaceService) => void;
}) {
  return <div className="mt-3 divide-y divide-border overflow-hidden rounded-panel border border-border bg-card">{services.map(service => <ServiceRow key={service.id} service={service} busyKey={busyKey} onOpen={() => onOpen(service)} onInstall={() => onInstall(service)} />)}</div>;
}

function ShowMore({ remaining, onClick }: { remaining: number; onClick: () => void }) {
  return <div className="mt-3 flex justify-center"><Button size="sm" variant="secondary" data-testid="plugin-show-more" onClick={onClick}>Show {Math.min(remaining, PAGE_SIZE)} more</Button></div>;
}

function PluginMarketplace() {
  const [catalog, setCatalog] = useState<MarketplaceCatalog>();
  const [appStates, setAppStates] = useState<MarketplaceAppAuthState[]>();
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [provider, setProvider] = useState<MarketplaceProvider | "all">("all");
  const [scope, setScope] = useState<CatalogScope>("public");
  const [view, setView] = useState<PluginView>("featured");
  const [category, setCategory] = useState("all");
  const [pageLimit, setPageLimit] = useState(PAGE_SIZE);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [targets, setTargets] = useState<Record<string, InstallTarget>>({});
  const [results, setResults] = useState<Record<string, MarketplaceActionResult[]>>({});
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [catalogFailed, setCatalogFailed] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);
  const appStatesRef = useRef<MarketplaceAppAuthState[]>();
  const resolvedRef = useRef<MarketplaceCatalog>();
  const authRefreshBusy = useRef(false);

  const refreshAuth = useCallback(async () => {
    if (authRefreshBusy.current) return;
    authRefreshBusy.current = true;
    try { setAppStates(await bridgeApi.marketplaceAppAuthStates()); setAuthFailed(false); }
    catch { setAuthFailed(true); }
    finally { authRefreshBusy.current = false; }
  }, []);
  const refresh = useCallback(async () => { setLoading(true); try { setCatalog(await bridgeApi.marketplaceCatalog()); setCatalogFailed(false); } catch { setCatalogFailed(true); } finally { setLoading(false); } }, []);
  // oxlint-disable-next-line react/set-state-in-effect -- refresh raises its loading flag (already up on mount) and sets the rest from its answer
  useEffect(() => { void refresh(); }, [refresh]);
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- refreshAuth sets state only from its answer, after an await
    void refreshAuth();
    const timer = window.setInterval(() => {
      const needsAuthRefresh = resolvedRef.current?.providers.some(item => item.variants.some(variant => variant.installed && variant.authenticationState.toLowerCase() !== "connected" && (variant.appConnectorIds.length > 0 || variant.connectorType === "app")));
      // A failed or never-completed identity load keeps polling, so a single
      // transient failure cannot hide app rows until the screen is reopened.
      if (needsAuthRefresh || !appStatesRef.current) void refreshAuth();
    }, 15_000);
    return () => window.clearInterval(timer);
  }, [refreshAuth]);
  useResetOnChange([query, provider, scope, view, category], () => setPageLimit(PAGE_SIZE));

  // App identities arrive after the catalog (Codex app/list is slow, and it is
  // the same call the auth poll makes). Keeping them in separate state means a
  // late catalog can never drop a resolved name.
  const resolved = useMemo(() => catalog ? applyAppAuthStates(catalog, appStates ?? []) : undefined, [catalog, appStates]);
  useEffect(() => { appStatesRef.current = appStates; }, [appStates]);
  useEffect(() => { resolvedRef.current = resolved; }, [resolved]);
  const allServices = useMemo(() => groupMarketplaceServices(resolved?.providers.flatMap(item => item.variants) ?? [], MARKETPLACE_ALIASES), [resolved]);
  const namedServices = useMemo(() => allServices.filter(service => !isUnnamedService(service)), [allServices]);
  const services = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return namedServices.filter(service => {
      const providerMatch = provider === "all" || service.variants.some(variant => variant.provider === provider);
      const searchMatch = !needle || service.name.toLowerCase().includes(needle) || service.description?.toLowerCase().includes(needle) || service.variants.some(variant => variant.capabilities.some(capability => capability.toLowerCase().includes(needle)));
      return providerMatch && searchMatch && serviceScope(service) === scope;
    });
  }, [namedServices, provider, query, scope]);
  const installed = useMemo(() => services.filter(service => service.variants.some(variant => variant.installed)), [services]);
  const searching = !!query.trim();
  const hasUnnamedServices = useMemo(() => allServices.some(isUnnamedService), [allServices]);
  const resolvingNames = !!resolved && !appStates && !authFailed && hasUnnamedServices;
  const namesFailed = !!resolved && !appStates && authFailed && hasUnnamedServices;
  const categories = useMemo(() => {
    const buckets = new Map<string, number>();
    for (const service of services) {
      const key = serviceCategory(service) ?? "";
      buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
    return [...buckets.entries()]
      .map(([key, count]) => ({ key, count, label: key ? categoryLabel(key) : "Other" }))
      .sort((a, b) => {
        if ((a.key === "") !== (b.key === "")) return a.key === "" ? 1 : -1;
        return b.count - a.count || a.label.localeCompare(b.label);
      });
  }, [services]);
  // A category the catalog no longer has falls back to All before it paints.
  if (category !== "all" && !categories.some(item => item.key === category)) setCategory("all");
  const visible = useMemo(() => {
    if (searching) return services;
    if (view === "all") return category === "all" ? services : services.filter(service => (serviceCategory(service) ?? "") === category);
    if (view === "installed") return installed;
    return [];
  }, [searching, services, view, category, installed]);
  const paged = useMemo(() => visible.slice(0, pageLimit), [visible, pageLimit]);
  const remaining = Math.max(0, visible.length - paged.length);
  const featuredInstalled = installed.slice(0, FEATURED_LIMIT);
  const popular = useMemo(() => services
    .filter(service => !service.variants.some(variant => variant.installed))
    .map(service => ({ service, popularity: servicePopularity(service) }))
    .filter(item => item.popularity > 0)
    .sort((a, b) => b.popularity - a.popularity || a.service.name.localeCompare(b.service.name))
    .slice(0, FEATURED_LIMIT)
    .map(item => item.service), [services]);

  const install = async (service: MarketplaceService, retry = false) => {
    const previous = results[service.id] ?? [];
    const target = targets[service.id] ?? (service.variants.length > 1 ? "both" : service.variants[0].provider);
    const selected = retry ? failedVariants(service.variants, previous) : service.variants.filter(variant => target === "both" || variant.provider === target).filter(variant => !variant.installed);
    if (!selected.length) return;
    setBusyKey(`${service.id}:install`);
    try { const next = await installVariants(selected, bridgeApi.marketplaceAction); setResults(current => ({ ...current, [service.id]: retry ? [...previous.filter(item => item.success), ...next] : next })); setSelectedId(service.id); await refresh(); void refreshAuth(); }
    finally { setBusyKey(null); }
  };
  const act = async (service: MarketplaceService, variant: MarketplaceVariant, action: MarketplaceAction) => {
    setBusyKey(`${service.id}:${variant.provider}`);
    try { const result = await bridgeApi.marketplaceAction(variant.provider, variant.pluginId, variant.marketplace, action); setResults(current => ({ ...current, [service.id]: [result] })); await refresh(); void refreshAuth(); }
    finally { setBusyKey(null); }
  };

  const selected = selectedId ? allServices.find(service => service.id === selectedId) : undefined;
  if (selected) {
    return <PluginDetailPage
      service={selected}
      busyKey={busyKey}
      target={targets[selected.id] ?? (selected.variants.length > 1 ? "both" : selected.variants[0].provider)}
      results={results[selected.id] ?? []}
      onBack={() => setSelectedId(null)}
      onTarget={target => setTargets(current => ({ ...current, [selected.id]: target }))}
      onInstall={() => void install(selected)}
      onRetry={() => void install(selected, true)}
      onAction={(variant, action) => void act(selected, variant, action)}
    />;
  }

  return <div className="h-full min-h-0 overflow-y-auto">
    <div className={SCREEN_CONTENT}>
      <ScreenHeading title="Plugins" action={<Button variant="quiet" size="icon-sm" onClick={() => { void refresh(); void refreshAuth(); }} disabled={loading} loading={loading} aria-label="Refresh apps" tooltip="Refresh apps"><RefreshCw aria-hidden="true" /></Button>} />
      <InputGroup className="mt-4"><InputGroupAddon><Search aria-hidden="true" /></InputGroupAddon><InputGroupInput size="sm" value={query} onChange={event => setQuery(event.target.value)} aria-label="Search apps" placeholder="Search apps" /></InputGroup>

      {catalog?.providers.map(item => item.error && <div key={item.provider} className="mt-3 flex items-start gap-2 rounded-panel border border-warning/30 bg-warning/10 px-3 py-2 text-caption text-warning"><AlertCircle className="mt-0.5 shrink-0" size={12} /><span className="min-w-0 break-words"><b>{providerLabel(item.provider)}:</b> {friendlyError(item.error, "Couldn't load its plugins.")}</span></div>)}
      {resolvingNames && <SkeletonRegion label="Resolving connector names" className="mt-3"><Skeleton className="h-2.5 w-40" /></SkeletonRegion>}
      {namesFailed && <p role="status" className="mt-3 flex flex-wrap items-center gap-2 text-caption text-warning"><AlertCircle size={12} aria-hidden="true" />Connector names could not be resolved.<Button variant="link" size="inline" onClick={() => void refreshAuth()}>Retry</Button></p>}
      {loading && !catalog && <PluginListSkeleton />}
      {catalogFailed && !loading && !catalog && <p role="status" className="mt-5 flex items-center gap-2 text-meta text-warning"><AlertCircle size={12} aria-hidden="true" />Plugins could not be loaded. Use refresh to try again.</p>}

      {!!resolved && <>
        <div className="mt-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          <Segmented label="App views" value={view} options={PLUGIN_VIEWS.map(value => ({ value, label: pluginViewLabel(value) }))} onChange={setView} />
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
            <Segmented label="Catalog" value={scope} options={[{ value: "public" as CatalogScope, label: "Public" }, { value: "personal" as CatalogScope, label: "Personal" }]} onChange={setScope} />
            <SlidersHorizontal size={12} aria-hidden="true" />
            <Segmented label="Provider" value={provider} options={(["all", "codex", "claude"] as const).map(value => ({ value, label: value === "all" ? "All" : providerLabel(value) }))} onChange={setProvider} />
          </div>
        </div>

        {searching || view === "all" ? <>
          {!searching && categories.length > 0 && <div className="mt-4 flex flex-wrap gap-1.5">
            <Button variant="chip" size="2xs" data-category="all" data-active={category === "all"} aria-pressed={category === "all"} onClick={() => setCategory("all")}>All <span className="text-muted-foreground">{services.length}</span></Button>
            {categories.map(item => <Button key={item.key || "other"} variant="chip" size="2xs" data-category={item.key || "other"} data-active={category === item.key} aria-pressed={category === item.key} onClick={() => setCategory(item.key)}>{item.label} <span className="text-muted-foreground">{item.count}</span></Button>)}
          </div>}
          <section className="mt-5" aria-labelledby="catalog-heading">
            <div className="flex items-center justify-between gap-3">
              <h2 id="catalog-heading" className="text-ui font-medium text-muted-foreground">{searching ? "Search results" : category === "all" ? "All apps" : category === "" ? "Other" : categoryLabel(category)}</h2>
              <span className="shrink-0 text-caption text-muted-foreground">{visible.length} apps</span>
            </div>
            {paged.length ? <ServiceList services={paged} busyKey={busyKey} onOpen={service => setSelectedId(service.id)} onInstall={service => void install(service)} /> : <PluginEmptyState title="No matching apps" detail="Try another search, scope, or provider." />}
            {remaining > 0 && <ShowMore remaining={remaining} onClick={() => setPageLimit(limit => limit + PAGE_SIZE)} />}
          </section>
        </> : view === "installed" ? <section className="mt-5" aria-labelledby="installed-heading">
          <div className="flex items-center justify-between gap-3"><h2 id="installed-heading" className="text-ui font-medium text-muted-foreground">Installed</h2><span className="shrink-0 text-caption text-muted-foreground">{installed.length} apps</span></div>
          {paged.length ? <ServiceList services={paged} busyKey={busyKey} onOpen={service => setSelectedId(service.id)} onInstall={service => void install(service)} /> : <PluginEmptyState title="No apps installed yet" detail="Switch scope or browse the catalog to add one." />}
          {remaining > 0 && <ShowMore remaining={remaining} onClick={() => setPageLimit(limit => limit + PAGE_SIZE)} />}
        </section> : <>
          <section className="mt-5" aria-labelledby="installed-heading">
            <div className="flex items-center justify-between gap-3"><h2 id="installed-heading" className="text-meta font-medium text-muted-foreground">Installed</h2><span className="shrink-0 text-caption text-muted-foreground">{installed.length} apps</span></div>
            {featuredInstalled.length ? <ServiceList services={featuredInstalled} busyKey={busyKey} onOpen={service => setSelectedId(service.id)} onInstall={service => void install(service)} /> : <p className="mt-3 text-caption text-muted-foreground">No apps installed yet.</p>}
            {installed.length > featuredInstalled.length && <Button variant="text" size="2xs" onClick={() => setView("installed")} className="mt-3 -ms-1.5">{installed.length - featuredInstalled.length} more installed apps</Button>}
          </section>
          <section className="mt-6" aria-labelledby="popular-heading">
            <h2 id="popular-heading" className="text-meta font-medium text-muted-foreground">Popular</h2>
            {popular.length ? <ServiceList services={popular} busyKey={busyKey} onOpen={service => setSelectedId(service.id)} onInstall={service => void install(service)} /> : <p className="mt-3 text-caption text-muted-foreground">Popular apps appear as providers report install counts.</p>}
          </section>
          <RowButton size="card" tone="surface" shape="panel" onClick={() => setView("all")} className="mt-6 justify-between">
            <span className="text-ui font-medium text-foreground">Browse all {services.length} {services.length === 1 ? "app" : "apps"}</span>
            <ChevronRight size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
          </RowButton>
        </>}
      </>}
    </div>
  </div>;
}

type StoreSection = "apps" | "plugins" | "skills";

const STORE_SECTIONS: { id: StoreSection; label: string; hint: string }[] = [
  { id: "apps", label: "Apps", hint: "Built into Bridge." },
  { id: "plugins", label: "Plugins", hint: "Connect tools such as GitHub or Slack." },
  { id: "skills", label: "Skills", hint: "Add workflows such as reviewing code or creating documents." },
];

/** The Store: Bridge's own apps, the harnesses' plugins, and skills. */
export function MarketplaceScreen({ onOpenApp }: { onOpenApp?: (key: AppKey) => void } = {}) {
  const [section, setSection] = useState<StoreSection>("apps");
  return <div className="flex h-full min-h-0 flex-col">
    <nav className={cn("flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 border-b border-border py-2", SCREEN_PADDING_X)} aria-label="Store sections">
      <Segmented label="Store sections" value={section} options={STORE_SECTIONS.map(item => ({ value: item.id, label: item.label }))} onChange={setSection} />
      <p className="text-xs text-muted-foreground">{STORE_SECTIONS.find(item => item.id === section)!.hint}</p>
    </nav>
    <div className="min-h-0 flex-1">{section === "apps" ? <StoreApps onOpenApp={onOpenApp} /> : section === "plugins" ? <PluginMarketplace/> : <SkillMarketplace/>}</div>
  </div>;
}
