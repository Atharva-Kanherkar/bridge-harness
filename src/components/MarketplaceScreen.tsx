import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, Check, ChevronRight, ExternalLink, Package, RefreshCw, RotateCcw, SearchX, ShieldCheck, Unplug, X } from "lucide-react";
import { ScreenHeading } from "./ui/screen";
import { AppScreen } from "./AppScreen";
import { cn } from "@/lib/utils";
import { Skeleton, SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { bridgeApi } from "../api";
import { friendlyError } from "../errors";
import { applyAppAuthStates, authenticationLabel, categoryLabel, compatibilityLabels, failedVariants, groupMarketplaceServices, installVariants, isUnnamedService, MARKETPLACE_ALIASES, serviceCategory, servicePopularity, verifiedBrandLogoUrl, type MarketplaceService } from "../marketplace";
import type { MarketplaceAction, MarketplaceActionResult, MarketplaceAppAuthState, MarketplaceCatalog, MarketplaceProvider, MarketplaceVariant } from "../types";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MetaLine, SectionHeading } from "@/components/ui/app-page";
import { AppTabs } from "@/components/ui/app-tabs";
import { FilterMenu } from "@/components/ui/filter-menu";
import { ListRow } from "@/components/ui/list-row";
import { PaneState } from "@/components/ui/pane";
import { SearchReveal } from "@/components/ui/search-reveal";
import { SegmentedGroup, SegmentedItem } from "@/components/ui/segmented";
import { SkillMarketplace } from "./SkillMarketplace";
import { BuildApp, StoreApps } from "./StoreApps";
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
  const rounding = "rounded-tile";
  const text = size === "sm" ? "text-meta" : size === "lg" ? "text-lg" : "text-ui";
  if (icon) return <span className={`inline-flex shrink-0 items-center justify-center overflow-hidden ${rounding} border border-border bg-muted p-1.5 ${dimensions}`} aria-hidden="true"><img src={icon} alt="" referrerPolicy="no-referrer" onError={() => setFailedIcons(current => current.includes(icon) ? current : [...current, icon])} className="h-full w-full object-contain" /></span>;
  return <span className={`inline-flex shrink-0 items-center justify-center ${rounding} border border-border bg-accent font-display font-semibold text-foreground ${dimensions} ${text}`} aria-hidden="true">{initials}</span>;
}

function Status({ variant }: { variant: MarketplaceVariant }) {
  const auth = authenticationLabel(variant.authenticationState);
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-meta text-muted-foreground">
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
  return <article>
    <ListRow rule="always" className="min-h-[72px]" lead={<ServiceIcon service={service} />} title={service.name} onOpen={onOpen} chevron={!installable}
      badge={service.variants.every(variant => variant.installed) && <Check size={13} className="shrink-0 text-success" aria-label="Installed" />}
      description={<span className="line-clamp-2">{service.description || "Provider plugin for Bridge agents"}</span>}
      end={installable && <Button variant="outline" aria-label={`Install ${service.name}`} loading={working} disabled={!!busyKey} onClick={onInstall}>Install</Button>} />
  </article>;
}

function PluginDetailPage({ service, busyKey, target, results, onTarget, onInstall, onRetry, onAction }: {
  service: MarketplaceService;
  busyKey: string | null;
  target: InstallTarget;
  results: MarketplaceActionResult[];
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

  return <>
    <ScreenHeading title={service.name} lead={<ServiceIcon service={service} size="lg" />}
      description={sourceUrl && <a className="flex max-w-full items-center gap-1 text-meta text-foreground/68 underline-offset-2 transition-colors hover:text-foreground hover:underline" href={sourceUrl} target="_blank" rel="noreferrer"><span className="truncate">{sourceUrl.replace(/^https?:\/\//, "")}</span><ExternalLink size={12} className="shrink-0" aria-hidden="true" /></a>}
      action={installable
        ? <Button loading={working} disabled={!!busyKey} onClick={onInstall}><Package aria-hidden="true" />Install</Button>
        : <MetaLine tone="success"><Check aria-hidden="true" />Installed</MetaLine>} />
    <div className="mt-4 flex flex-wrap items-center gap-1.5">
      {hasCodex && <Badge variant="secondary">Codex</Badge>}
      {hasClaude && <Badge variant="secondary">Claude Code</Badge>}
      {labels.map(label => <Badge key={label} variant={label === "Separate login required" ? "warning" : "outline"}>{label}</Badge>)}
    </div>

    <section className="mt-8">
      <SectionHeading title="About" />
      <p className="mt-2 max-w-2xl text-ui leading-relaxed text-foreground/85">{service.description || "Provider plugin for Bridge agents"}</p>
      {capabilities.length > 0 && <div className="mt-4 flex flex-wrap gap-1.5">
        {capabilities.map(capability => <Badge key={capability} variant="outline">{capability}</Badge>)}
      </div>}
    </section>

    <section className="mt-10">
      <SectionHeading title="Providers" />
      {service.variants.map(variant => {
        const key = `${service.id}:${variant.provider}`;
        const variantWorking = busyKey === key;
        const nextToggle: MarketplaceAction = variant.enabled ? "disable" : "enable";
        const canToggle = variant.supportedActions.includes(nextToggle);
        const isCodexApp = variant.provider === "codex" && variant.connectorType === "app";
        const canAuthenticate = variant.supportedActions.includes("authenticate") && ((isCodexApp && variant.authenticationState.toLowerCase() !== "connected") || variant.authenticationState.toLowerCase() === "required");
        return <ListRow key={`${variant.provider}:${variant.pluginId}`} className="flex-wrap" title={providerLabel(variant.provider)} badge={variant.version && <span className="font-mono text-caption text-foreground/65">v{variant.version}</span>} description={<Status variant={variant} />}
          end={variant.installed && <>
            {canToggle && <Button variant="ghost" loading={variantWorking} disabled={!!busyKey} onClick={() => onAction(variant, nextToggle)}>{actionLabel(nextToggle)}</Button>}
            {variant.supportedActions.includes("update") && <Button variant="ghost" disabled={!!busyKey} onClick={() => onAction(variant, "update")}>Update</Button>}
            {variant.supportedActions.includes("uninstall") && <Button variant="destructive-ghost" disabled={!!busyKey} onClick={() => onAction(variant, "uninstall")}>Uninstall</Button>}
            {canAuthenticate && <Button variant="outline" disabled={!!busyKey} onClick={() => onAction(variant, "authenticate")}><ShieldCheck aria-hidden="true" />{isCodexApp ? "Connect" : `Connect ${providerLabel(variant.provider)}`}</Button>}
          </>} />;
      })}
    </section>

    {installable && <section className="mt-10">
      <SectionHeading title="Install for" />
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <SegmentedGroup label="Install for">
          {(["codex", "claude", "both"] as InstallTarget[]).map(value => {
            const disabled = (value === "codex" && !hasCodex) || (value === "claude" && !hasClaude) || (value === "both" && (!hasCodex || !hasClaude));
            return <SegmentedItem key={value} active={target === value} disabled={disabled} onClick={() => onTarget(value)}>{value === "both" ? "Both" : providerLabel(value)}</SegmentedItem>;
          })}
        </SegmentedGroup>
        <Button variant="outline" loading={working} disabled={!!busyKey} onClick={onInstall}><Package aria-hidden="true" />Install for {target === "both" ? "both" : providerLabel(target)}</Button>
      </div>
    </section>}

    {!!results.length && <section className="mt-8 rounded-control bg-foreground/4 px-4 py-3 text-ui" aria-label="Install results" role="status">
      {results.map(result => <div key={`${result.provider}:${result.pluginId}`} className="flex items-start gap-2 py-1">{result.success ? <Check className="mt-0.5 shrink-0 text-success" size={14} aria-hidden="true" /> : <X className="mt-0.5 shrink-0 text-destructive" size={14} aria-hidden="true" />}<span className="min-w-0 break-words text-foreground/75"><b className="font-medium text-foreground">{providerLabel(result.provider)}:</b> {result.error ? friendlyError(result.error, `Couldn't ${result.action} it.`) : result.message}</span></div>)}
      {!!failed.length && <Button variant="outline" className="mt-2" disabled={!!busyKey} onClick={onRetry}><RotateCcw aria-hidden="true" />Retry failed provider</Button>}
    </section>}
  </>;
}

function PluginListSkeleton() {
  return <div data-testid="plugin-catalog-skeleton" >
    <SkeletonRows label="Loading apps" rows={6} lead="tile" />
  </div>;
}

function ServiceList({ services, busyKey, onOpen, onInstall }: {
  services: MarketplaceService[];
  busyKey: string | null;
  onOpen: (service: MarketplaceService) => void;
  onInstall: (service: MarketplaceService) => void;
}) {
  return <div className="grid gap-x-10 @min-[900px]/main:grid-cols-2">{services.map(service => <ServiceRow key={service.id} service={service} busyKey={busyKey} onOpen={() => onOpen(service)} onInstall={() => onInstall(service)} />)}</div>;
}

function ShowMore({ remaining, onClick }: { remaining: number; onClick: () => void }) {
  return <div className="mt-4"><Button variant="ghost" data-testid="plugin-show-more" onClick={onClick}>Show {Math.min(remaining, PAGE_SIZE)} more</Button></div>;
}

/** The harnesses' plugins. The Store's toolbar owns the search and, while a
 *  plugin is open, the way back, so both live in its parent. */
function PluginMarketplace({ query, openId, onOpen }: { query: string; openId: string | null; onOpen: (plugin: { id: string; name: string } | null) => void }) {
  const [catalog, setCatalog] = useState<MarketplaceCatalog>();
  const [appStates, setAppStates] = useState<MarketplaceAppAuthState[]>();
  const [loading, setLoading] = useState(true);
  const [provider, setProvider] = useState<MarketplaceProvider | "all">("all");
  const [scope, setScope] = useState<CatalogScope>("public");
  const [view, setView] = useState<PluginView>("featured");
  const [category, setCategory] = useState("all");
  const [pageLimit, setPageLimit] = useState(PAGE_SIZE);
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
    try { const next = await installVariants(selected, bridgeApi.marketplaceAction); setResults(current => ({ ...current, [service.id]: retry ? [...previous.filter(item => item.success), ...next] : next })); onOpen(service); await refresh(); void refreshAuth(); }
    finally { setBusyKey(null); }
  };
  const act = async (service: MarketplaceService, variant: MarketplaceVariant, action: MarketplaceAction) => {
    setBusyKey(`${service.id}:${variant.provider}`);
    try { const result = await bridgeApi.marketplaceAction(variant.provider, variant.pluginId, variant.marketplace, action); setResults(current => ({ ...current, [service.id]: [result] })); await refresh(); void refreshAuth(); }
    finally { setBusyKey(null); }
  };

  const selected = openId ? allServices.find(service => service.id === openId) : undefined;
  if (selected) {
    return <PluginDetailPage
      service={selected}
      busyKey={busyKey}
      target={targets[selected.id] ?? (selected.variants.length > 1 ? "both" : selected.variants[0].provider)}
      results={results[selected.id] ?? []}
      onTarget={target => setTargets(current => ({ ...current, [selected.id]: target }))}
      onInstall={() => void install(selected)}
      onRetry={() => void install(selected, true)}
      onAction={(variant, action) => void act(selected, variant, action)}
    />;
  }

  const serviceRows = (list: MarketplaceService[]) => <ServiceList services={list} busyKey={busyKey} onOpen={onOpen} onInstall={service => void install(service)} />;
  return <>
    <ScreenHeading title="Plugins" description="Connect tools such as GitHub or Slack to your agents." className="mb-6" action={<>
      {!!resolved && <>
        <FilterMenu label="App views" value={view} options={PLUGIN_VIEWS.map(value => ({ value, label: pluginViewLabel(value) }))} onChange={setView} />
        {view === "all" && categories.length > 0 && <FilterMenu label="Category" width={240} value={category} onChange={setCategory}
          options={[{ value: "all", label: "All categories", hint: String(services.length) }, ...categories.map(item => ({ value: item.key, label: item.label, hint: String(item.count) }))]} />}
        <FilterMenu label="Provider" value={provider} options={(["all", "codex", "claude"] as const).map(value => ({ value, label: value === "all" ? "All providers" : providerLabel(value) }))} onChange={setProvider} />
        <FilterMenu label="Catalog" value={scope} options={[{ value: "public" as CatalogScope, label: "Public" }, { value: "personal" as CatalogScope, label: "Personal" }]} onChange={setScope} />
      </>}
      <Button variant="ghost" size="icon" onClick={() => { void refresh(); void refreshAuth(); }} disabled={loading} loading={loading} aria-label="Refresh apps" tooltip="Refresh"><RefreshCw aria-hidden="true" /></Button>
    </>} />

    {catalog?.providers.map(item => item.error && <MetaLine key={item.provider} tone="warning" className="mb-4"><AlertCircle aria-hidden="true" /><span className="min-w-0 break-words"><b className="font-medium">{providerLabel(item.provider)}:</b> {friendlyError(item.error, "Couldn't load its plugins.")}</span></MetaLine>)}
    {resolvingNames && <SkeletonRegion label="Resolving connector names" className="mb-4"><Skeleton className="h-2.5 w-40" /></SkeletonRegion>}
    {namesFailed && <p role="status" className="mb-4 flex flex-wrap items-center gap-2 text-meta text-warning"><AlertCircle size={14} aria-hidden="true" />Connector names could not be resolved.<Button variant="link" size="inline" onClick={() => void refreshAuth()}>Retry</Button></p>}
    {loading && !catalog && <PluginListSkeleton />}
    {catalogFailed && !loading && !catalog && <PaneState icon={Unplug} title="Plugins could not be loaded" role="status" action={<Button variant="outline" onClick={() => { void refresh(); void refreshAuth(); }}><RotateCcw aria-hidden="true" />Try again</Button>}>Check your connection, then try again.</PaneState>}

    {!!resolved && (searching || view === "all" ? <section aria-labelledby="catalog-heading">
      <SectionHeading id="catalog-heading" title={searching ? "Search results" : category === "all" ? "All apps" : category === "" ? "Other" : categoryLabel(category)} count={visible.length} />
      {paged.length ? serviceRows(paged) : <PaneState icon={SearchX} title="No matching apps">Try another search, catalog or provider.</PaneState>}
      {remaining > 0 && <ShowMore remaining={remaining} onClick={() => setPageLimit(limit => limit + PAGE_SIZE)} />}
    </section> : view === "installed" ? <section aria-labelledby="installed-heading">
      <SectionHeading id="installed-heading" title="Installed" count={installed.length} />
      {paged.length ? serviceRows(paged) : <PaneState icon={Unplug} title="No apps installed yet" action={<Button variant="outline" onClick={() => setView("all")}>Browse all</Button>}>Switch catalog or browse to add one.</PaneState>}
      {remaining > 0 && <ShowMore remaining={remaining} onClick={() => setPageLimit(limit => limit + PAGE_SIZE)} />}
    </section> : <>
      <section aria-labelledby="installed-heading">
        <SectionHeading id="installed-heading" title="Installed" count={installed.length} />
        {featuredInstalled.length ? serviceRows(featuredInstalled) : <p className="pt-2 text-ui text-foreground/70">No apps installed yet.</p>}
        {installed.length > featuredInstalled.length && <Button variant="ghost" onClick={() => setView("installed")} className="mt-3 -ml-3">{installed.length - featuredInstalled.length} more installed apps</Button>}
      </section>
      <section className="mt-10" aria-labelledby="popular-heading">
        <SectionHeading id="popular-heading" title="Popular" />
        {popular.length ? serviceRows(popular) : <p className="pt-2 text-ui text-foreground/70">Popular apps appear as providers report install counts.</p>}
      </section>
      <Button variant="outline" className="mt-6" onClick={() => setView("all")}>Browse all {services.length} {services.length === 1 ? "app" : "apps"}<ChevronRight aria-hidden="true" /></Button>
    </>)}
  </>;
}

type StoreSection = "apps" | "plugins" | "skills";

const STORE_SECTIONS: { value: StoreSection; label: string }[] = [
  { value: "apps", label: "Apps" },
  { value: "plugins", label: "Plugins" },
  { value: "skills", label: "Skills" },
];
const SEARCH: Record<StoreSection, { label: string; placeholder: string }> = {
  apps: { label: "Search your apps", placeholder: "Search apps" },
  plugins: { label: "Search apps", placeholder: "Search plugins" },
  skills: { label: "Search skills", placeholder: "Search skills or publishers" },
};

/** The Store: Bridge's own apps, the harnesses' plugins, and skills. */
export function MarketplaceScreen({ onOpenApp }: { onOpenApp?: (key: AppKey) => void } = {}) {
  const [section, setSection] = useState<StoreSection>("apps");
  const [queries, setQueries] = useState<Record<StoreSection, string>>({ apps: "", plugins: "", skills: "" });
  const [plugin, setPlugin] = useState<{ id: string; name: string } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const open = section === "plugins" ? plugin : null;
  // A plugin's page opens at its top, whatever the list was scrolled to.
  useEffect(() => { if (open && scroll.current) scroll.current.scrollTop = 0; }, [open]);
  return <AppScreen app="store" lead={open ? "heading" : "tabs"} scrollRef={scroll}
    crumbs={open ? [{ label: "Plugins", onClick: () => setPlugin(null) }, { label: open.name }] : undefined}
    actions={!open && <>
      {section === "apps" && <BuildApp />}
      <SearchReveal key={section} {...SEARCH[section]} value={queries[section]} onChange={value => setQueries(current => ({ ...current, [section]: value }))} />
    </>}>
    <div className={cn("mb-8", open && "hidden")}><AppTabs label="Store sections" tabs={STORE_SECTIONS} value={section} onChange={setSection} /></div>
    {section === "apps" ? <StoreApps query={queries.apps} onOpenApp={onOpenApp} />
      : section === "plugins" ? <PluginMarketplace query={queries.plugins} openId={plugin?.id ?? null} onOpen={setPlugin} />
      : <SkillMarketplace query={queries.skills} />}
  </AppScreen>;
}
