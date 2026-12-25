import { useState } from "react";
import { Radio } from "@base-ui/react/radio";
import { Check } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup } from "@/components/ui/radio-group";
import { bridgeApi } from "../../api";
import { friendlyError } from "../../errors";
import type { CloudOwner, MemoryRecord } from "../../protocol/generated/protocol";

/** Copies one personal rule to a team. */
export function ShareRule({ rule, owners, onShared, onClose }: { rule: MemoryRecord; owners: CloudOwner[]; onShared: (team: string) => void; onClose: () => void }) {
  const teams = owners.filter(owner => owner.kind === "team");
  const [teamId, setTeamId] = useState(teams[0]?.id ?? "");
  const [sharing, setSharing] = useState(false);
  const [failure, setFailure] = useState<string>();
  const share = async () => {
    setSharing(true);
    setFailure(undefined);
    try {
      await bridgeApi.shareTasteRule(rule.id, teamId);
      onShared(teams.find(team => team.id === teamId)?.name ?? "team");
    } catch (cause) {
      setFailure(friendlyError(cause, "Couldn't share that rule."));
      setSharing(false);
    }
  };
  return <Dialog open onOpenChange={open => { if (!open && !sharing) onClose(); }}>
    <DialogContent aria-label="Share rule with team" className="max-w-md" showCloseButton={false}>
      <DialogHeader>
        <DialogTitle>Share rule with team</DialogTitle>
        <DialogDescription>Copies this rule to the team in Bridge Cloud. Your personal rule stays unchanged.</DialogDescription>
      </DialogHeader>
      <div className="flex flex-col gap-3 px-4 pb-2 sm:px-6">
        <p className="text-ui text-foreground">{rule.body}</p>
        <RadioGroup aria-label="Choose a team" value={teamId} onValueChange={setTeamId} disabled={sharing}>
          <div className="grid gap-1.5">
            {teams.map(team => {
              const parent = team.parentOwnerId ? owners.find(owner => owner.id === team.parentOwnerId) : undefined;
              const selected = teamId === team.id;
              return <Radio.Root key={team.id} value={team.id} nativeButton render={<Button variant={selected ? "secondary" : "outline"} className="w-full justify-between text-left" />}>
                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className="truncate font-medium">{team.name}</span>
                  {parent && <span className="truncate text-meta text-foreground/65">{parent.name}</span>}
                </span>
                {selected && <Check className="size-3.5 shrink-0 text-foreground" aria-hidden="true" />}
              </Radio.Root>;
            })}
          </div>
        </RadioGroup>
        {failure && <p role="alert" className="text-meta text-destructive">{failure}</p>}
      </div>
      <DialogFooter variant="bare" className="items-center">
        <Button variant="ghost" disabled={sharing} onClick={onClose}>Cancel</Button>
        <Button loading={sharing} disabled={!teamId} onClick={() => void share()}>Share with team</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
