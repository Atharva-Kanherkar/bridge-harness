import { useEffect, useMemo, useState } from "react";
import { bridgeApi } from "./api";
import type { ReviewJob } from "./protocol/generated/protocol";
import { seedReviews, trackReview, type ActiveReviews } from "./activeReviews";

export function useActiveReviews(): readonly ReviewJob[] {
  const [reviews, setReviews] = useState<ActiveReviews>(() => new Map());
  useEffect(() => {
    let active = true;
    let off: (() => void) | undefined;
    const touched = new Set<string>();
    void bridgeApi.onReviewJobUpdated(({ job }) => {
      if (!active) return;
      touched.add(job.id);
      setReviews(current => trackReview(current, job));
    }).then(unlisten => {
      if (!active) return unlisten();
      off = unlisten;
      return bridgeApi.reviewOverview(1).then(overview => {
        if (active) setReviews(current => seedReviews(current, overview.jobs, touched));
      });
    }).catch(() => undefined);
    return () => { active = false; off?.(); };
  }, []);
  return useMemo(() => [...reviews.values()], [reviews]);
}
