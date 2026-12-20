import type { ReactNode, Ref } from "react";
import { CalendarRange } from "lucide-react";
import { APP_GLYPHS, appById, type AppId } from "../apps/registry";
import { AppPage } from "@/components/ui/app-page";
import { AppToolbar, type AppCrumb } from "@/components/ui/app-toolbar";
import { SkeletonRows } from "@/components/ui/skeleton";

export function AppScreen({ app, crumbs, actions, lead, fill, scrollRef, className, children }: {
  app: AppId;
  crumbs?: readonly AppCrumb[];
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

export function AppScreenLoading({ app }: { app: AppId }) {
  const name = appById(app).name;
  return <AppScreen app={app}><SkeletonRows label={`Loading ${name}`} rows={5} lead="icon" trailing /></AppScreen>;
}

export function WorkScreenLoading() {
  return <AppPage toolbar={<AppToolbar icon={CalendarRange} name="Work" />}><SkeletonRows label="Loading work" rows={5} lead="icon" trailing /></AppPage>;
}
