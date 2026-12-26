import type { FlySize } from "./machines";

/** Fly.io's regions with what each multiplies the price by. Its prices are on
 *  https://fly.io/pricing.md; these are from December 2026. */
export const FLY_REGIONS = [
  { id: "iad", label: "Virginia, US", longitude: -77, price: 1 },
  { id: "sjc", label: "California, US", longitude: -122, price: 1.192 },
  { id: "lhr", label: "London", longitude: 0, price: 1.135 },
  { id: "fra", label: "Frankfurt", longitude: 9, price: 1.154 },
  { id: "sin", label: "Singapore", longitude: 104, price: 1.269 },
  { id: "nrt", label: "Tokyo", longitude: 140, price: 1.308 },
] as const;

export const FLY_SIZES: { id: FlySize; cpus: number; memory: number; hourly: number }[] = [
  { id: "small", cpus: 2, memory: 4, hourly: 0.0353 },
  { id: "medium", cpus: 4, memory: 8, hourly: 0.0705 },
  { id: "large", cpus: 8, memory: 16, hourly: 0.141 },
];

export const flyRegionLabel = (id: string) => FLY_REGIONS.find(region => region.id === id)?.label ?? id;

export function flySizeLabel(id: FlySize): string {
  const size = FLY_SIZES.find(size => size.id === id);
  return size ? `${size.cpus} CPUs, ${size.memory} GB memory` : id;
}

/** What an hour costs there while the machine is on. */
export function flyHourly(size: FlySize, region: string): string {
  const base = FLY_SIZES.find(known => known.id === size)?.hourly ?? 0;
  const factor = FLY_REGIONS.find(known => known.id === region)?.price ?? 1;
  return `$${(base * factor).toFixed(2)}`;
}

/** The region closest to a clock this many minutes behind UTC, as
 *  `Date.getTimezoneOffset` gives it in winter. */
export function nearestFlyRegion(offsetMinutes = new Date(new Date().getFullYear(), 0, 1).getTimezoneOffset()): string {
  const longitude = -offsetMinutes / 4;
  const away = (region: { longitude: number }) => Math.abs(region.longitude - longitude);
  return FLY_REGIONS.reduce((best, region) => (away(region) < away(best) ? region : best), FLY_REGIONS[0] as typeof FLY_REGIONS[number]).id;
}
