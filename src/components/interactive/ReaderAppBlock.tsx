/**
 * Someone else's app block, on a shared page read in Bridge (A9). The block
 * is the published copy: its view and what it may call, never the author's
 * sign-ins. Nothing calls a tool until this reader picks one of their own
 * connections and approves this exact block; until then, and when they have
 * no connection, the view gets the author's kept reads if there are any.
 * A changed block has a new hash, finds no approval, and asks again. The
 * block closes its open when it goes, and when the reader changes connection.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ShieldCheck } from "lucide-react";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { ArtifactAppConnection, PersonalAppConnection, PublishedAppBlock } from "../../protocol/generated/protocol";
import { Button } from "../ui/button";
import { SelectField } from "../ui/select";
import { Skeleton, SkeletonRegion } from "../ui/skeleton";
import { connectionLabel, connectionExtras } from "../personalAppShared";
import { AppBlockView, useLiveTools, type LiveSend } from "./AppBlock";
import { snapshotCaller } from "./appHost";
import { bridgeStorage } from "./bridgeStorage";

export const UNAVAILABLE = "This app isn't in the published page any more.";

const close = (openId: string) => void bridgeApi.closePersonalAppSurface(openId).catch(() => undefined);

const connectionName = (connection: PersonalAppConnection) => [connectionLabel(connection.harness), ...connectionExtras(connection)].join(", ");

type State = { kind: "checking" } | { kind: "failed"; text: string } | { kind: "approved"; openId: string; connection: PersonalAppConnection } | Exclude<ArtifactAppConnection, { kind: "approved" }>;

interface Props {
  artifactId: string;
  pageId: string;
  blockId: string;
  block: PublishedAppBlock | undefined;
  theme: "light" | "dark";
}

export function ReaderAppBlock({ block, ...rest }: Props) {
  if (!block) return <p role="note" className="my-3 rounded-md border border-dashed border-border px-3 py-2 text-meta text-muted-foreground">{UNAVAILABLE}</p>;
  // A changed block, or another page's, is a new block: nothing approved for
  // the old one carries over, and an answer for it is closed and ignored.
  return <ReaderApp key={`${rest.artifactId}\n${rest.blockId}\n${block.blockContentHash}`} block={block} {...rest} />;
}

function ReaderApp({ artifactId, pageId, blockId, block, theme }: Props & { block: PublishedAppBlock }) {
  const [state, setState] = useState<State>({ kind: "checking" });
  const [choice, setChoice] = useState(0);
  const [approving, setApproving] = useState(false);
  // Each "Change connection" asks for the reader's connections again.
  const [asked, setAsked] = useState(0);
  const hash = block.blockContentHash;
  // The open this block holds: closed when another replaces it or the block goes.
  const held = useRef<string | null>(null);
  const mounted = useRef(true);
  const hold = useCallback((openId: string | null) => {
    const earlier = held.current;
    held.current = openId;
    if (earlier && earlier !== openId) close(earlier);
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      hold(null);
    };
  }, [hold]);

  useEffect(() => {
    let current = true;
    void bridgeApi.getArtifactAppConnection({ artifactId, blockId, blockContentHash: hash, ...(asked > 0 ? { ask: true } : {}) }).then(
      answer => {
        if (!current) {
          if (answer.kind === "approved") close(answer.openId);
          return;
        }
        hold(answer.kind === "approved" ? answer.openId : null);
        setState(answer);
      },
      reason => { if (current) setState({ kind: "failed", text: friendlyError(reason, "Bridge couldn't check this app's connection.") }); },
    );
    return () => { current = false; };
  }, [artifactId, blockId, hash, asked, hold]);

  const approve = async (connection: PersonalAppConnection) => {
    if (approving) return;
    setApproving(true);
    try {
      const approved = await bridgeApi.approveArtifactAppConnection({ artifactId, blockId, blockContentHash: hash, connection });
      // The block went (or changed) while this was approved: nothing may use it.
      if (!mounted.current) return close(approved.openId);
      hold(approved.openId);
      setState({ kind: "approved", openId: approved.openId, connection: approved.connection });
    } catch (reason) {
      if (mounted.current) setState({ kind: "failed", text: friendlyError(reason, "Bridge couldn't approve this app.") });
    } finally {
      if (mounted.current) setApproving(false);
    }
  };

  const changeConnection = () => {
    hold(null);
    setChoice(0);
    setState({ kind: "checking" });
    setAsked(count => count + 1);
  };

  const openId = state.kind === "approved" ? state.openId : null;
  const send = useCallback<LiveSend>(
    (tool, args, approvalToken) => bridgeApi.callArtifactAppTool({ openId: openId ?? "", blockContentHash: hash, tool, arguments: args, approvalToken }),
    [openId, hash],
  );
  const live = useLiveTools(openId ? send : null, block.writes);
  const kept = useMemo(() => snapshotCaller(block.snapshot?.calls ?? []), [block.snapshot]);
  const snapshotAt = openId ? null : (block.snapshot?.at ?? null);

  let status: React.ReactNode;
  if (state.kind === "checking") status = <SkeletonRegion label="Your connections"><Skeleton width="meta" /></SkeletonRegion>;
  else if (state.kind === "approved")
    status = (
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex min-w-0 flex-1 items-center gap-1.5"><ShieldCheck aria-hidden className="size-3.5" />Live through your {connectionName(state.connection)} connection. Writes ask first.</span>
        <Button size="compact" variant="outline" onClick={changeConnection}>Change connection</Button>
      </div>
    );
  else if (state.kind === "notConnected") status = `Connect ${state.server} in Claude Code or Codex to load live data here.`;
  else if (state.kind === "failed") status = state.text;
  else {
    const picked = state.connections[Math.min(choice, state.connections.length - 1)]!;
    status = (
      <div className="flex flex-wrap items-center gap-2" role="group" aria-label="Allow this app">
        <span className="min-w-0 flex-1">
          Let this app read {block.reads.join(", ") || "nothing"}{block.writes.length ? ` and ask before ${block.writes.join(", ")}` : ""} on {block.server}, with your own connection. Nothing runs until you allow it.
        </span>
        {state.connections.length > 1 && (
          <SelectField label="Connection" size="sm" value={String(choice)} onChange={next => setChoice(Number(next))} options={state.connections.map((connection, index) => ({ value: String(index), label: connectionName(connection) }))} />
        )}
        <Button size="compact" loading={approving} onClick={() => void approve(picked)}>
          Allow{state.connections.length === 1 ? ` with ${connectionName(picked)}` : ""}
        </Button>
      </div>
    );
  }

  return (
    <AppBlockView
      // The view starts again once live, so its first reads are live too.
      key={openId ?? "kept"}
      info={block}
      view={block.viewHtml}
      blockId={blockId}
      frame="local"
      storage={bridgeStorage(pageId, blockId)}
      theme={theme}
      callTool={openId ? live.callTool : kept}
      review={live.review}
      snapshotAt={snapshotAt}
      status={status}
    />
  );
}
