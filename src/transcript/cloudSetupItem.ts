import type { ConversationItem } from "./item";

/** A row that stands for the setup of a cloud project (cloudSetup.ts). The phone groups by this too, and it bundles nothing outside `src`. */
export const isCloudSetupItem = (item: Pick<ConversationItem, "data">): boolean => item.data.cloudSetupRun !== undefined;
