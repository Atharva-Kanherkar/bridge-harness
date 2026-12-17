import type { ReactNode, Ref } from "react";
import { CalendarRange } from "lucide-react";
import { APP_GLYPHS, appById, type AppId } from "../apps/registry";
import { AppPage } from "@/components/ui/app-page";
import { AppToolbar, type AppCrumb } from "@/components/ui/app-toolbar";
import { SkeletonRows } from "@/components/ui/skeleton";

/**
 * A built-in app's screen. Its name and mark come from the registry, so the
 * toolbar, the launcher, the Store and the pins cannot disagree.
 */
export function AppScreen({ app, crumbs, actions, lead, fill, scrollRef, className, children }: {
  app: AppId;
  crumbs?: readonly AppCrumb[];
  /** The toolbar's right side: at most one filled button. */
  actions?: ReactNode;
  lead?: "heading" | "tabs";
  fill?: boolean;
  scrollRef?: Ref<HTMLDivElement>;
  className?: string;
  children: ReactNode;
}) {
  return <AppPage lead={lead} fill={fill} scrollRef={scrollRef} className={className}
    toolbar={<AppToolbar icon={APP_GLYPHS[app]} name={appById(app).name} crumbs={crumbs}>{actions}</AppToolbar>}>
    {children}
  </AppPage>;
}

/** An app whose code is still loading: its toolbar at once, rows under it. */
export function AppScreenLoading({ app }: { app: AppId }) {
  const name = appById(app).name;
  return <AppScreen app={app}><SkeletonRows label={`Loading ${name}`} rows={5} lead="icon" trailing /></AppScreen>;
}

/** Work is a window destination rather than an app, so it names itself. */
export function WorkScreenLoading() {
  return <AppPage toolbar={<AppToolbar icon={CalendarRange} name="Work" />}><SkeletonRows label="Loading work" rows={5} lead="icon" trailing /></AppPage>;
}
