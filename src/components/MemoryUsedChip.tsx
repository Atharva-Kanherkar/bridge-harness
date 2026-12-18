import type { MemoryPacketAudit } from "../types";
import { Button } from "@/components/ui/button";

export function MemoryUsedChip({
  audit,
  onOpenMemory,
}: {
  audit: MemoryPacketAudit | null;
  onOpenMemory: () => void;
}) {
  if (!audit || audit.selected.length === 0) return null;
  const count = audit.selected.length;
  return <div className="flex items-center gap-3 text-caption text-faint">
    <span aria-hidden="true" className="h-px flex-1 bg-border" />
    <Button variant="text" size="2xs"
      aria-label={`Open Memory, ${count} ${count === 1 ? "memory" : "memories"} used in this session`}
      onClick={onOpenMemory}
    >
      Recalled {count} {count === 1 ? "memory" : "memories"}
    </Button>
    <span aria-hidden="true" className="h-px flex-1 bg-border" />
  </div>;
}
