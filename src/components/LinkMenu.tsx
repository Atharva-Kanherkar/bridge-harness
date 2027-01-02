import { useEffect, useRef, useState } from "react";
import { Check, Copy, ExternalLink, PanelRight } from "lucide-react";
import { Kbd } from "@/components/ui/kbd";
import { MenuDetail, MenuItem, MenuPanel, MenuSeparator, useMenuPanel } from "@/components/ui/menu-panel";
import { openInSystemBrowser, openThrough, setLinkChooser } from "../externalLinks";
import { formatShortcut, isMacPlatform } from "../lib/platform";
import { useLatest } from "../useLatest";
import { useCopy } from "./Markdown";

/** A place inside Bridge that can show a link. */
export type BridgeLinkTarget = {
  /** Bridge is the better place for this link, so it is the first row and what a Command-click does. */
  leads: boolean;
  open: () => void;
};

export type LinkMenuProps = {
  /** Undefined when nothing on screen can show the link. */
  bridgeTarget: (url: string) => BridgeLinkTarget | undefined | Promise<BridgeLinkTarget | undefined>;
  onError: (reason: unknown) => void;
};

/** The menu for a web link in chat text or a terminal. */
export function LinkMenu({ bridgeTarget, onError }: LinkMenuProps) {
  const menu = useMenuPanel<HTMLElement>({ width: 264, height: 208 });
  const [shown, setShown] = useState<{ url: string; bridge?: BridgeLinkTarget }>();
  const latest = useLatest({ bridgeTarget, openBeside: menu.openBeside });
  const asked = useRef(0);

  useEffect(() => {
    setLinkChooser(async ({ url, beside, point, direct }) => {
      const turn = ++asked.current;
      if (direct) {
        await openThrough(url, async link => {
          const bridge = await latest.current.bridgeTarget(link);
          if (!bridge?.leads) return false;
          bridge.open();
          return true;
        });
        return;
      }
      const found = latest.current.bridgeTarget(url);
      const bridge = found instanceof Promise ? await found : found;
      // Another link was clicked, or this one left the screen, during the wait.
      if (turn !== asked.current || (beside instanceof Element && !beside.isConnected)) return;
      setShown({ url, bridge });
      latest.current.openBeside(beside, point);
    });
    return () => setLinkChooser(undefined);
  }, [latest]);

  const url = shown?.url ?? "";
  const bridge = shown?.bridge;
  const first = <Kbd>{formatShortcut({ meta: true }, isMacPlatform() ? " click" : "click")}</Kbd>;
  const inBridge = bridge && <MenuItem
    key="bridge"
    label="Open in Bridge"
    leading={<PanelRight aria-hidden="true" />}
    trailing={bridge.leads ? first : undefined}
    onClick={() => { menu.close(); bridge.open(); }}
  />;
  const inBrowser = <MenuItem
    key="browser"
    label="Open in browser"
    leading={<ExternalLink aria-hidden="true" />}
    trailing={bridge?.leads ? undefined : first}
    onClick={() => { menu.close(); void openInSystemBrowser(url).catch(onError); }}
  />;
  return <MenuPanel controller={menu} label={`Open ${url}`}>
    <MenuDetail>{url}</MenuDetail>
    <MenuSeparator />
    {bridge?.leads ? [inBridge, inBrowser] : [inBrowser, inBridge]}
    <MenuSeparator />
    <CopyLink key={menu.openSeq} url={url} />
  </MenuPanel>;
}

function CopyLink({ url }: { url: string }) {
  const { copied, copy } = useCopy(url);
  return <MenuItem keepOpen label={copied ? "Copied" : "Copy link"} leading={copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />} onClick={copy} />;
}
