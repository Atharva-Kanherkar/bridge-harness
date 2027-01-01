import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { SkeletonRegion, SkeletonRows } from "@/components/ui/skeleton";
import { DELETED_PERSON, isDeletedPerson, type Api, type RoiVerdict, type SeatRoi } from "../api";
import { planName } from "../seatPlans";
import { TableFrame } from "../TableFrame";
import { Notice } from "../ui";
import { formatCost, formatCount, harnessName } from "../usage";

/**
 * The Seats screen's ROI tab (Team Dashboard 17): each open seat's verdict over
 * the last 30 days, from the same rules as Plan decisions, with what acting on
 * it would change on the monthly bill and what its use was worth at list API
 * prices. A seat without 30 days of data says so and shows the rules' best
 * guess, never a verdict.
 */

const VERDICTS: Record<RoiVerdict, { label: string; variant: "dashed" | "warning" | "info" | "muted" }> = {
  thin_data: { label: "Not enough data", variant: "dashed" },
  barely_used: { label: "Barely used", variant: "warning" },
  needs_more: { label: "Needs more", variant: "info" },
  at_limit: { label: "At its limit", variant: "warning" },
  could_downgrade: { label: "Could downgrade", variant: "info" },
  right_sized: { label: "Right sized", variant: "muted" },
};

/** A monthly change: "+$80.00" costs more, "−$20.00" saves, "None" when there is nothing to say. */
export function formatImpact(microusd: number | null): string {
  if (microusd === null) return "None";
  if (microusd === 0) return formatCost(0);
  return `${microusd > 0 ? "+" : "\u2212"}${formatCost(Math.abs(microusd))}`;
}

/** "6.4x", "<0.1x" for some use that rounds to nothing, or "None" when it cannot be worked out. */
export function formatMultiple(value: number | null, apiEquivalent: number | null = null): string {
  if (value === null) return "None";
  if (value === 0 && apiEquivalent !== null && apiEquivalent > 0) return "<0.1x";
  return `${value.toLocaleString("en-US", { maximumFractionDigits: 1 })}x`;
}

const CELL = "px-3 py-2 align-top";
const NUMBER = `${CELL} text-right tabular-nums whitespace-nowrap`;

export function SeatRoiPanel({ api, orgId }: { api: Api; orgId: string }) {
  const [roi, setRoi] = useState<SeatRoi | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    let live = true;
    api.seatRoi(orgId).then(
      (value) => live && setRoi(value),
      (failure: unknown) => live && setError(failure),
    );
    return () => {
      live = false;
    };
  }, [api, orgId]);

  if (roi === null) {
    return error ? (
      <Notice error={error} />
    ) : (
      <SkeletonRegion label="Reading seat ROI">
        <SkeletonRows rows={4} />
      </SkeletonRegion>
    );
  }
  if (roi.seats.length === 0) {
    return <p className="rounded-card border border-dashed border-border px-4 py-6 text-center text-ui text-muted-foreground">No open seats to judge.</p>;
  }
  return (
    <div className="flex flex-col gap-3">
      <TableFrame label="Seat ROI">
        <table aria-label="Seat ROI" className="w-full text-left text-ui">
          <thead className="text-meta text-muted-foreground">
            <tr className="border-b border-border">
              <th scope="col" className="px-3 py-2 font-normal">
                Person
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Seat
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Verdict
              </th>
              <th scope="col" className="px-3 py-2 font-normal">
                Why
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal whitespace-nowrap">
                Monthly impact
              </th>
              <th scope="col" className="px-3 py-2 text-right font-normal whitespace-nowrap">
                Value multiple
                <span className="block text-caption">list API prices</span>
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {roi.seats.map((row) => {
              const shown = VERDICTS[row.verdict];
              const person = isDeletedPerson(row.person_id) ? DELETED_PERSON : row.name || row.email || row.person_id;
              return (
                <tr key={row.seat_id} data-seat={row.seat_id}>
                  <td className={CELL}>
                    <span className="font-medium break-all">{person}</span>
                  </td>
                  <td className={`${CELL} whitespace-nowrap`}>
                    {harnessName(row.harness)} {planName(row)}
                    <span className="block text-meta text-muted-foreground">{formatCost(row.monthly_microusd)} a month</span>
                  </td>
                  <td className={CELL}>
                    <div className="flex flex-col items-start gap-0.5">
                      <Badge variant={shown.variant}>{shown.label}</Badge>
                      {row.verdict === "thin_data" ? (
                        <span className="text-meta text-muted-foreground">Best guess: {VERDICTS[row.best_guess].label}</span>
                      ) : null}
                    </div>
                  </td>
                  <td className={`${CELL} min-w-48`}>{row.reason}</td>
                  <td className={NUMBER}>{formatImpact(row.monthly_impact_microusd)}</td>
                  <td className={NUMBER}>{formatMultiple(row.value_multiple, row.api_equivalent_microusd)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </TableFrame>
      <p className="text-meta text-muted-foreground">
        {formatCount(roi.totals.seats)} open seats, {formatCost(roi.totals.monthly_microusd)} a month. Acting on every verdict and best guess would change that by{" "}
        {formatImpact(roi.totals.monthly_impact_microusd)}. Verdicts read the last {roi.window_days} days, with the thresholds in Plan decisions. Value
        multiple is at list API prices, not a saving: subscription use priced as API calls over what the seat cost, never billed.
      </p>
    </div>
  );
}
