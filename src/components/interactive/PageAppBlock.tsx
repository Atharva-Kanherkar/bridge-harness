/**
 * The author's own app in a block of their page, in Bridge (A9). It runs
 * their latest locked version live through a page-block open, which never
 * replaces the app's Store pane. The author chooses here whether readers of
 * the published page see the reads this block shows ("Include my data"):
 * the choice is kept on their Mac for this block and app, never in the page
 * (which collaborators can edit), and turning it off deletes what was kept.
 */

import { useCallback, useEffect, useState } from "react";
import { RotateCcw } from "lucide-react";
import { bridgeApi } from "../../api";
import { useResetOnChange } from "../../useResetOnChange";
import { friendlyError } from "../../errors";
import type { PersonalAppOpen } from "../../protocol/generated/protocol";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Skeleton, SkeletonRegion } from "../ui/skeleton";
import { AppBlockView, useLiveTools, type LiveSend } from "./AppBlock";
import { bridgeStorage } from "./bridgeStorage";

export const SNAPSHOT_ON = "Readers of the published page see what this block shows you now, as of when you last used it.";
const NO_WRITES: readonly string[] = [];

const close = (openId: string) => void bridgeApi.closePersonalAppSurface(openId).catch(() => undefined);

/**
 * Opens of one page block, one at a time and in the order asked. Each open
 * replaces the block's earlier one and records the author's choice, so two
 * in flight at once (the box ticked and unticked quickly) could land in the
 * wrong order and leave the block keeping reads it was told not to.
 */
const turns = new Map<string, Promise<unknown>>();
function inTurn<T>(key: string, work: () => Promise<T>): Promise<T> {
  const next = (turns.get(key) ?? Promise.resolve()).catch(() => undefined).then(work);
  turns.set(key, next);
  void next.finally(() => { if (turns.get(key) === next) turns.delete(key); }).catch(() => undefined);
  return next;
}

export const SNAPSHOT_OFF = "Readers see live data only in Bridge, through their own connection.";

interface Props {
  pageId: string;
  blockId: string;
  appId: string;
  theme: "light" | "dark";
}

export function PageAppBlock({ pageId, blockId, appId, theme }: Props) {
  const [app, setApp] = useState<PersonalAppOpen>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  // The author's change to the stored choice; undefined keeps it.
  const [choice, setChoice] = useState<boolean>();
  // The choice in effect, as the open answered it.
  const [snapshot, setSnapshot] = useState(false);

  useResetOnChange([`${pageId}\n${blockId}\n${appId}`], () => setChoice(undefined));
  const opening = `${pageId}\n${blockId}\n${appId}\n${choice}\n${attempt}`;
  useResetOnChange([opening], () => {
    setApp(undefined);
    setError("");
  });
  useEffect(() => {
    let current = true;
    let openId: string | undefined;
    void (async () => {
      try {
        const opened = await inTurn(`${pageId}\n${blockId}`, () => bridgeApi.openPageAppBlock({ pageId, blockId, appId, ...(choice === undefined ? {} : { snapshot: choice }) }));
        // The block went, or asked again, while this opened: nothing may use it.
        if (!current) return close(opened.openId);
        openId = opened.openId;
        setSnapshot(opened.snapshot === true);
        const loaded = await bridgeApi.getPersonalAppOpen({ openId: opened.openId, contentHash: opened.contentHash });
        if (current) setApp(loaded);
      } catch (reason) {
        if (current) setError(friendlyError(reason, "Couldn't open this app."));
      }
    })();
    return () => {
      current = false;
      if (openId) close(openId);
    };
  }, [pageId, blockId, appId, choice, attempt]);

  const send = useCallback<LiveSend>(
    (tool, args, approvalToken) => {
      if (!app) return Promise.reject(new Error("This app is not open")); // raw-error: the view's own call error
      return bridgeApi.callPersonalAppTool({ openId: app.openId, contentHash: app.contentHash, tool, arguments: args, approvalToken });
    },
    [app],
  );
  const { callTool, review } = useLiveTools(app ? send : null, app?.writes ?? NO_WRITES);

  if (error)
    return (
      <div role="alert" className="my-3 flex flex-wrap items-center gap-2 rounded-md border border-dashed border-border px-3 py-2 text-meta text-muted-foreground" data-app-block={blockId}>
        <span className="min-w-0 flex-1">{error}</span>
        <Button size="compact" variant="outline" onClick={() => setAttempt(count => count + 1)}>
          <RotateCcw aria-hidden="true" />
          Try again
        </Button>
      </div>
    );
  if (!app) {
    return (
      <SkeletonRegion label="App" className="my-3">
        <Skeleton className="h-24 w-full" />
      </SkeletonRegion>
    );
  }
  return (
    <AppBlockView
      info={app}
      view={app.viewHtml}
      blockId={blockId}
      frame="local"
      storage={bridgeStorage(pageId, blockId)}
      theme={theme}
      callTool={callTool}
      review={review}
      status={snapshot ? SNAPSHOT_ON : SNAPSHOT_OFF}
      actions={
        <label className="flex cursor-default items-center gap-1.5 text-meta text-muted-foreground">
          <Checkbox checked={choice ?? snapshot} onCheckedChange={checked => setChoice(checked === true)} />
          Include my data
        </label>
      }
    />
  );
}
