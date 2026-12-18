import type { UsageResolution, UsageSummaryResult } from "./types";
import { buildUsageReport, chartY, periodKey, type ChartGeometry, type HarnessReport, type ModelReport, type PeriodReport, type UsageMetric, type UsageReport } from "./usageReport";

export type TokenKind = "cacheReadTokens" | "cacheWriteTokens" | "uncachedInputTokens" | "outputTokens";

export const TOKEN_KINDS: readonly { key: TokenKind; label: string }[] = [
  { key: "cacheReadTokens", label: "Cache read" },
  { key: "cacheWriteTokens", label: "Cache write" },
  { key: "uncachedInputTokens", label: "Uncached input" },
  { key: "outputTokens", label: "Output" },
];

export function harnessValue(entry: HarnessReport, metric: UsageMetric): number {
  return metric === "cost" ? entry.costMicrousd : entry.processedTokens;
}

export function modelValue(model: ModelReport, metric: UsageMetric): number {
  return metric === "cost" ? model.costMicrousd : model.tokens;
}

export function modelSeries(model: ModelReport, metric: UsageMetric): number[] {
  return metric === "cost" ? model.costByPeriod : model.tokensByPeriod;
}

export function periodValue(period: PeriodReport, metric: UsageMetric): number {
  return metric === "cost" ? period.costMicrousd : period.tokens;
}

export function periodHarnessValue(period: PeriodReport, harness: string, metric: UsageMetric): number {
  return (metric === "cost" ? period.costByHarness[harness] : period.tokensByHarness[harness]) ?? 0;
}

export function harnessesByMetric(report: UsageReport, metric: UsageMetric): HarnessReport[] {
  return [...report.harnesses].sort((a, b) => harnessValue(b, metric) - harnessValue(a, metric) || a.harness.localeCompare(b.harness));
}

export function modelsOf(report: UsageReport, harness: string, metric: UsageMetric): ModelReport[] {
  return report.models.filter(model => model.harness === harness).sort((a, b) => modelValue(b, metric) - modelValue(a, metric) || a.model.localeCompare(b.model));
}

const fixed = (value: number) => Number(value.toFixed(2)).toString();

export function straightPaths(values: readonly number[], max: number, geometry: ChartGeometry): { line: string; area: string } {
  if (values.length === 0) return { line: "", area: "" };
  const baseline = fixed(geometry.height);
  if (values.length === 1) {
    const y = fixed(chartY(values[0], max, geometry));
    return { line: `M0,${y} L${geometry.width},${y}`, area: `M0,${y} L${geometry.width},${y} L${geometry.width},${baseline} L0,${baseline} Z` };
  }
  const points = values.map((value, index) => `${fixed((index / (values.length - 1)) * geometry.width)},${fixed(chartY(value, max, geometry))}`);
  const line = `M${points.join(" L")}`;
  return { line, area: `${line} L${geometry.width},${baseline} L0,${baseline} Z` };
}

export function evenTicks(count: number, target = 5): number[] {
  if (count <= 0) return [];
  if (count === 1) return [0];
  const steps = Math.min(target, count);
  const ticks = Array.from({ length: steps }, (_, index) => Math.round((index * (count - 1)) / (steps - 1)));
  return [...new Set(ticks)];
}

export function axisFraction(index: number, count: number): number {
  return count <= 1 ? 0.5 : index / (count - 1);
}

export interface StackSegment { harness: string; value: number; start: number; end: number }
export interface StackColumn { period: string; total: number; segments: StackSegment[] }

export function stackColumns(periods: readonly PeriodReport[], harnesses: readonly string[], metric: UsageMetric): StackColumn[] {
  return periods.map(period => {
    let running = 0;
    const segments: StackSegment[] = [];
    for (const harness of harnesses) {
      const value = periodHarnessValue(period, harness, metric);
      if (value <= 0) continue;
      segments.push({ harness, value, start: running, end: running + value });
      running += value;
    }
    return { period: period.period, total: running, segments };
  });
}

export interface Rect { x: number; y: number; w: number; h: number }
export interface Tile<T> extends Rect { item: T; value: number }

function worstRatio(areas: readonly number[], side: number): number {
  const sum = areas.reduce((total, area) => total + area, 0);
  const most = Math.max(...areas);
  const least = Math.min(...areas);
  return Math.max((side * side * most) / (sum * sum), (sum * sum) / (side * side * least));
}

export function squarify<T>(items: readonly { item: T; value: number }[], rect: Rect): Tile<T>[] {
  const positive = items.filter(entry => entry.value > 0).sort((a, b) => b.value - a.value);
  const total = positive.reduce((sum, entry) => sum + entry.value, 0);
  if (total <= 0 || rect.w <= 0 || rect.h <= 0) return [];
  const scale = (rect.w * rect.h) / total;
  let rest = positive.map(entry => ({ ...entry, area: entry.value * scale }));
  let { x, y, w, h } = rect;
  const out: Tile<T>[] = [];
  while (rest.length > 0) {
    const side = Math.min(w, h);
    let count = 1;
    while (count < rest.length && worstRatio(rest.slice(0, count + 1).map(entry => entry.area), side) <= worstRatio(rest.slice(0, count).map(entry => entry.area), side)) count += 1;
    const row = rest.slice(0, count);
    const rowArea = row.reduce((sum, entry) => sum + entry.area, 0);
    const last = count === rest.length;
    if (w >= h) {
      const width = last ? w : rowArea / h;
      let cursor = y;
      row.forEach((entry, index) => {
        const height = index === row.length - 1 ? y + h - cursor : entry.area / width;
        out.push({ item: entry.item, value: entry.value, x, y: cursor, w: width, h: height });
        cursor += height;
      });
      x += width; w -= width;
    } else {
      const height = last ? h : rowArea / w;
      let cursor = x;
      row.forEach((entry, index) => {
        const width = index === row.length - 1 ? x + w - cursor : entry.area / height;
        out.push({ item: entry.item, value: entry.value, x: cursor, y, w: width, h: height });
        cursor += width;
      });
      y += height; h -= height;
    }
    rest = rest.slice(count);
  }
  return out;
}

export interface TreemapGroup { harness: string; rect: Rect; tiles: Tile<ModelReport>[] }

export function treemap(report: UsageReport, metric: UsageMetric, rect: Rect): TreemapGroup[] {
  const groups = squarify(harnessesByMetric(report, metric).map(entry => ({ item: entry.harness, value: harnessValue(entry, metric) })), rect);
  return groups.map(group => ({
    harness: group.item,
    rect: { x: group.x, y: group.y, w: group.w, h: group.h },
    tiles: squarify(modelsOf(report, group.item, metric).map(model => ({ item: model, value: modelValue(model, metric) })), group),
  }));
}

export interface FlowNode {
  id: string;
  column: number;
  label: string;
  value: number;
  harness: string | null;
  kind: TokenKind | null;
  model: ModelReport | null;
  kinds: Record<TokenKind, number> | null;
  models: number;
  y: number;
  height: number;
}

export interface FlowLink {
  source: string;
  target: string;
  value: number;
  harness: string;
  sourceY: number;
  sourceHeight: number;
  targetY: number;
  targetHeight: number;
}

export interface FlowLayout { nodes: FlowNode[]; links: FlowLink[]; columns: number; height: number }

function kindsOf(model: ModelReport): Record<TokenKind, number> {
  return { cacheReadTokens: model.cacheReadTokens, cacheWriteTokens: model.cacheWriteTokens, uncachedInputTokens: model.uncachedInputTokens, outputTokens: model.outputTokens };
}

export function flowLayout(report: UsageReport, metric: UsageMetric, options: { height: number; padding: number; minNode: number; maxModels?: number }): FlowLayout {
  const maxModels = Math.max(1, options.maxModels ?? Number.POSITIVE_INFINITY);
  const harnessNodes: FlowNode[] = [];
  const modelNodes: FlowNode[] = [];
  const raw: { source: string; target: string; value: number; harness: string }[] = [];
  for (const entry of harnessesByMetric(report, metric)) {
    const value = harnessValue(entry, metric);
    if (value <= 0) continue;
    harnessNodes.push({ id: `h:${entry.harness}`, column: 0, label: entry.harness, value, harness: entry.harness, kind: null, model: null, kinds: null, models: 0, y: 0, height: 0 });
    const models = modelsOf(report, entry.harness, metric).filter(model => modelValue(model, metric) > 0);
    const shown = models.length > maxModels ? models.slice(0, maxModels - 1) : models;
    for (const model of shown) {
      const id = `m:${model.harness}:${model.model}`;
      modelNodes.push({ id, column: 1, label: model.model, value: modelValue(model, metric), harness: model.harness, kind: null, model, kinds: kindsOf(model), models: 1, y: 0, height: 0 });
      raw.push({ source: `h:${entry.harness}`, target: id, value: modelValue(model, metric), harness: entry.harness });
    }
    const rest = models.slice(shown.length);
    if (rest.length > 0) {
      const id = `m:${entry.harness}:*more`;
      const kinds = { cacheReadTokens: 0, cacheWriteTokens: 0, uncachedInputTokens: 0, outputTokens: 0 };
      for (const model of rest) for (const kind of TOKEN_KINDS) kinds[kind.key] += model[kind.key];
      const restValue = rest.reduce((sum, model) => sum + modelValue(model, metric), 0);
      modelNodes.push({ id, column: 1, label: `${rest.length} more`, value: restValue, harness: entry.harness, kind: null, model: null, kinds, models: rest.length, y: 0, height: 0 });
      raw.push({ source: `h:${entry.harness}`, target: id, value: restValue, harness: entry.harness });
    }
  }
  const columns: FlowNode[][] = [harnessNodes, modelNodes];
  if (metric === "tokens") {
    const kindNodes: FlowNode[] = [];
    for (const kind of TOKEN_KINDS) {
      const value = modelNodes.reduce((sum, node) => sum + (node.kinds?.[kind.key] ?? 0), 0);
      if (value > 0) kindNodes.push({ id: `k:${kind.key}`, column: 2, label: kind.label, value, harness: null, kind: kind.key, model: null, kinds: null, models: 0, y: 0, height: 0 });
    }
    for (const node of modelNodes) for (const kind of kindNodes) {
      const value = node.kinds?.[kind.kind!] ?? 0;
      if (value > 0) raw.push({ source: node.id, target: kind.id, value, harness: node.harness! });
    }
    columns.push(kindNodes);
  }

  const usable = columns.filter(column => column.length > 0);
  if (usable.length === 0) return { nodes: [], links: [], columns: columns.length, height: options.height };
  const scale = Math.min(...usable.map(column => (options.height - options.padding * (column.length - 1)) / column.reduce((sum, node) => sum + node.value, 0)));
  let height = options.height;
  for (const column of usable) {
    for (const node of column) node.height = Math.max(node.value * scale, options.minNode);
    height = Math.max(height, column.reduce((sum, node) => sum + node.height, 0) + options.padding * (column.length - 1));
  }
  for (const column of usable) {
    const extent = column.reduce((sum, node) => sum + node.height, 0) + options.padding * (column.length - 1);
    let cursor = (height - extent) / 2;
    for (const node of column) { node.y = cursor; cursor += node.height + options.padding; }
  }

  const byId = new Map(columns.flat().map(node => [node.id, node]));
  const links: FlowLink[] = raw.map(link => ({ ...link, sourceY: 0, sourceHeight: 0, targetY: 0, targetHeight: 0 }));
  for (const node of byId.values()) {
    let out = node.y;
    for (const link of links.filter(entry => entry.source === node.id).sort((a, b) => byId.get(a.target)!.y - byId.get(b.target)!.y)) {
      link.sourceY = out;
      link.sourceHeight = (link.value / node.value) * node.height;
      out += link.sourceHeight;
    }
    let into = node.y;
    for (const link of links.filter(entry => entry.target === node.id).sort((a, b) => byId.get(a.source)!.y - byId.get(b.source)!.y)) {
      link.targetY = into;
      link.targetHeight = (link.value / node.value) * node.height;
      into += link.targetHeight;
    }
  }
  return { nodes: columns.flat(), links, columns: columns.length, height };
}

export function spreadLabels(centers: readonly number[], gap: number, top: number, bottom: number): number[] {
  const placed = [...centers];
  for (let index = 0; index < placed.length; index += 1) {
    placed[index] = Math.max(placed[index], top, index > 0 ? placed[index - 1] + gap : top);
  }
  for (let index = placed.length - 1; index >= 0; index -= 1) {
    placed[index] = Math.min(placed[index], index < placed.length - 1 ? placed[index + 1] - gap : bottom);
  }
  return placed;
}

export function flowBandPath(link: FlowLink, x0: number, x1: number): string {
  const mid = (x0 + x1) / 2;
  const { sourceY: a, sourceHeight: ah, targetY: b, targetHeight: bh } = link;
  return `M${fixed(x0)},${fixed(a)} C${fixed(mid)},${fixed(a)} ${fixed(mid)},${fixed(b)} ${fixed(x1)},${fixed(b)} L${fixed(x1)},${fixed(b + bh)} C${fixed(mid)},${fixed(b + bh)} ${fixed(mid)},${fixed(a + ah)} ${fixed(x0)},${fixed(a + ah)} Z`;
}

export function mondayIndex(day: string): number {
  return (new Date(`${day.slice(0, 10)}T00:00:00Z`).getUTCDay() + 6) % 7;
}

export function calendarWeeks(days: readonly string[]): (number | null)[][] {
  if (days.length === 0) return [];
  const lead = mondayIndex(days[0]);
  const slots: (number | null)[] = [...Array.from({ length: lead }, () => null), ...days.map((_, index) => index)];
  while (slots.length % 7 !== 0) slots.push(null);
  const weeks: (number | null)[][] = [];
  for (let start = 0; start < slots.length; start += 7) weeks.push(slots.slice(start, start + 7));
  return weeks;
}

export function calendarAxis(periods: readonly string[], keys: readonly string[], resolution: UsageResolution): string[] {
  const known = new Set(periods);
  const extra = [...new Set(keys.filter(key => !known.has(key)))];
  if (extra.length === 0) return [...periods];
  const all = [...periods, ...extra].sort();
  if (resolution === "hour") return all;
  const day = (key: string) => Date.parse(`${key.slice(0, 10)}T00:00:00Z`);
  const first = day(all[0]);
  const last = day(all[all.length - 1]);
  if (!Number.isFinite(first) || !Number.isFinite(last)) return all;
  const dense: string[] = [];
  for (let at = first; at <= last; at += 86_400_000) dense.push(new Date(at).toISOString().slice(0, 10));
  return dense;
}

export function bucketKeys(summary: Pick<UsageSummaryResult, "buckets" | "resolution">): string[] {
  return summary.buckets.map(bucket => periodKey(bucket, summary.resolution));
}

export function orderedRange(anchor: number, end: number): [number, number] {
  return anchor <= end ? [anchor, end] : [end, anchor];
}

export function scopeReport(summary: Pick<UsageSummaryResult, "buckets" | "resolution">, periods: readonly string[], range: [number, number] | null): { report: UsageReport; periods: string[] } {
  if (!range) return { report: buildUsageReport(summary, periods), periods: [...periods] };
  const [from, to] = range;
  const scoped = periods.slice(Math.max(0, from), Math.min(periods.length, to + 1));
  const keep = new Set(scoped);
  const buckets = summary.buckets.filter(bucket => keep.has(periodKey(bucket, summary.resolution)));
  return { report: buildUsageReport({ buckets, resolution: summary.resolution }, scoped), periods: scoped };
}
