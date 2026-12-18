import type {
  ConnectorDescriptor,
  ConnectorInboxItem,
  ConnectorInboxResult,
  ConnectorPollStatus,
} from "./protocol/generated/protocol";

export type ConnectorItemArrivedPayload = {
  family: string;
  itemKey: string;
  headline: string;
  channelLabel: string;
  author: string;
};

export type ConnectorCardReadyPayload = {
  family: string;
  itemKey: string;
  headline: string;
  harnessRendered: boolean;
};

export type ConnectorItemResolvedPayload = {
  family: string;
  itemKey: string;
  succeeded: boolean;
};

export function toastKey(payload: { itemKey: string }): string {
  return payload.itemKey;
}

export type ConnectorToast = {
  key: string;
  itemKey: string;
  family: string;
  headline: string;
  detail: string;
  settled: boolean;
};

export function toastFromArrival(payload: ConnectorItemArrivedPayload): ConnectorToast {
  return {
    key: toastKey(payload),
    itemKey: payload.itemKey,
    family: payload.family,
    headline: payload.headline,
    detail: payload.channelLabel,
    settled: false,
  };
}

export function reduceToasts(
  toasts: ConnectorToast[],
  event:
    | { type: "arrived"; payload: ConnectorItemArrivedPayload }
    | { type: "card"; payload: ConnectorCardReadyPayload }
    | { type: "resolved"; payload: ConnectorItemResolvedPayload }
    | { type: "dismiss"; key: string },
): ConnectorToast[] {
  switch (event.type) {
    case "arrived": {
      const next = toastFromArrival(event.payload);
      if (toasts.some(toast => toast.key === next.key)) return toasts;
      return [...toasts, next];
    }
    case "card":
      return toasts.map(toast =>
        toast.itemKey === event.payload.itemKey
          ? { ...toast, headline: event.payload.headline, settled: true }
          : toast,
      );
    case "resolved":
      return toasts.filter(toast => toast.itemKey !== event.payload.itemKey);
    case "dismiss":
      return toasts.filter(toast => toast.key !== event.key);
  }
}

export function unreadCount(items: ConnectorInboxItem[]): number {
  return items.filter(item => item.state !== "resolved").length;
}

export function isUnresolved(item: ConnectorInboxItem): boolean {
  return item.state !== "resolved";
}

export function emptyStateFor(result: Pick<ConnectorInboxResult, "items" | "poll">): {
  tone: "caught-up" | "degraded" | "waiting";
  title: string;
  detail: string;
} | null {
  if (result.items.length) return null;
  const degraded = result.poll.find(status => status.degraded);
  if (degraded) {
    return {
      tone: "degraded",
      title: "Couldn’t read your inbox",
      detail: degraded.degraded ?? "The last check failed.",
    };
  }
  if (!result.poll.some(status => status.lastSuccessAt)) {
    return { tone: "waiting", title: "Checking your inbox", detail: "Bridge hasn’t completed a check yet." };
  }
  return { tone: "caught-up", title: "You’re all caught up", detail: "Nothing new since the last check." };
}

export function primaryConnector(connectors: ConnectorDescriptor[]): ConnectorDescriptor | undefined {
  return connectors.find(connector => connector.available)
    ?? connectors.find(connector => connector.hasInbox)
    ?? connectors[0];
}

export function inboxFamilies(connectors: ConnectorDescriptor[]): string[] {
  return connectors.filter(connector => connector.hasInbox).map(connector => connector.family);
}

export function hasAttention(result: Pick<ConnectorInboxResult, "unreadCount" | "poll">): boolean {
  return result.unreadCount > 0 || result.poll.some(status => status.degraded);
}

export function relativeTime(iso: string, now: Date = new Date()): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const seconds = Math.max(0, Math.round((now.getTime() - then) / 1000));
  if (seconds < 60) return "now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  return new Date(then).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

export function itemSubtitle(item: ConnectorInboxItem, now?: Date): string {
  const kind = item.kind === "directMessage" ? "DM" : item.kind === "mention" ? "Mention" : "Thread";
  const when = relativeTime(item.receivedAt, now);
  return when ? `${kind} · ${item.channelLabel} · ${when}` : `${kind} · ${item.channelLabel}`;
}

export function unavailableHint(connector: ConnectorDescriptor): string {
  return connector.explanation ?? `${connector.displayName} is not available.`;
}

export function isDegraded(poll: ConnectorPollStatus[], family?: string): boolean {
  return poll.some(status => (!family || status.family === family) && !!status.degraded);
}
