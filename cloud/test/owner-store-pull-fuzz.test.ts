// Random histories against the owner store's pull (#1483). A pull that leaves
// shared skills out must answer, for every other record, exactly what a store
// that never held a skill answers: the same records, once each, in order, at
// their latest version, with pages cut by the same count and byte rules.
//
// Each case writes a random mix of records and skills to one store and the
// same history without the skills to a twin. Simulated Macs sync both with
// random page sizes as the history grows, and every page is checked against a
// model of what the store holds, so a wrong page names its cursor and limit.

import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import type { ChangeResult, Page } from "../src/owner-store";
import { LIMITS, type Change } from "../src/validate";
import { change } from "./helpers";

/** A small seeded generator, so a failure names its case. */
function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const SKILL = "skill";
const OTHERS = ["settings", "notes", "taste_rule", "memory"];
const LIMIT_CHOICES = [1, 2, 3, 5, 8, 50, 500];
const MAC_EXCLUDES = [SKILL];

const PLAIN = { personId: "user_fuzz", deviceId: "dev_fuzz_0001", audit: null };
/** How the skills routes write: the slug and the live cap checked in the write. */
const SKILLS = { ...PLAIN, guard: { unique: "slug", maxLive: 200 } };

interface Row {
  collection: string;
  id: string;
  rev: number;
  seq: number;
  deleted: boolean;
  payload: string | null;
}

type Model = Map<string, Row>;

interface Mirror {
  cursor: number;
  rows: Map<string, Row>;
}

interface Profile {
  name: string;
  seed: number;
  batches: number;
  /** The share of write batches that are skills. */
  skills: number;
  /** The share of payloads near their collection's size limit. */
  big: number;
  /** Ids per collection, so records are created, changed, removed and made again. */
  ids: number;
}

const PROFILES: Profile[] = [
  { name: "small records, many skills", seed: 1483, batches: 160, skills: 0.4, big: 0.05, ids: 10 },
  { name: "small records, few skills", seed: 2026, batches: 160, skills: 0.1, big: 0.05, ids: 10 },
  { name: "mostly skills", seed: 77, batches: 140, skills: 0.8, big: 0.1, ids: 6 },
  { name: "pages cut by the 4 MB limit", seed: 4096, batches: 220, skills: 0.3, big: 0.9, ids: 24 },
  { name: "pages cut by the 4 MB limit, among large skills", seed: 512, batches: 200, skills: 0.5, big: 0.9, ids: 24 },
];

const key = (collection: string, id: string) => `${collection}/${id}`;
const utf8 = (text: string) => new TextEncoder().encode(text).length;

/** Size and an FNV-1a digest, so a failure never prints 60 KB of padding. */
function fingerprint(text: string | null): string | null {
  if (text === null) return null;
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `${utf8(text)}:${hash.toString(16)}`;
}

function payloadFor(collection: string, id: string, rev: number, next: () => number, big: number): unknown {
  if (collection === SKILL) {
    // Under the 512 KB skill limit, near it when big.
    const size = next() < big ? 200_000 + Math.floor(next() * 300_000) : 20 + Math.floor(next() * 400);
    return { slug: id, name: `Skill ${id}`, files: [{ path: "SKILL.md", text: `rev ${rev} ${"s".repeat(size)}` }] };
  }
  // Under the 64 KB limit, near it when big; some text is not ASCII.
  const size = next() < big ? 50_000 + Math.floor(next() * 13_000) : Math.floor(next() * 300);
  return { value: `${collection} ${id} rev ${rev} é ✓ 日本`, pad: "p".repeat(size) };
}

/** One push's worth of changes, all skills or all other records, made against the model. */
function batchFor(model: Model, profile: Profile, next: () => number): { skills: boolean; changes: Change[] } {
  const skills = next() < profile.skills;
  const size = 1 + Math.floor(next() * 4);
  const seen = new Set<string>();
  const changes: Change[] = [];
  for (let index = 0; index < size; index += 1) {
    const collection = skills ? SKILL : (OTHERS[Math.floor(next() * OTHERS.length)] ?? "settings");
    const id = `${collection === SKILL ? "skl" : "rec"}_${Math.floor(next() * profile.ids)}`;
    if (seen.has(key(collection, id))) continue;
    seen.add(key(collection, id));
    const current = model.get(key(collection, id));
    const baseRev = current?.rev ?? 0;
    if (current && !current.deleted && next() < 0.25) {
      changes.push(change({ collection, id, base_rev: baseRev, deleted: true, payload: null }));
    } else {
      changes.push(change({ collection, id, base_rev: baseRev, payload: payloadFor(collection, id, baseRev + 1, next, profile.big) }));
    }
  }
  return { skills, changes };
}

function record(model: Model, changes: Change[], answer: unknown): void {
  const results = answer as ChangeResult[];
  changes.forEach((sent, index) => {
    const result = results[index];
    if (result?.status !== "applied") throw new Error(`${key(sent.collection, sent.id)} did not apply: ${JSON.stringify(result)}`);
    model.set(key(sent.collection, sent.id), {
      collection: sent.collection,
      id: sent.id,
      rev: result.rev,
      seq: result.seq,
      deleted: sent.deleted,
      payload: sent.deleted ? null : JSON.stringify(sent.payload),
    });
  });
}

/** A push's answer without seqs, which differ between the store and its twin. */
function outcome(answer: unknown) {
  return (answer as ChangeResult[]).map((r) => [r.status, r.collection, r.id, "rev" in r ? r.rev : null]);
}

/** What the store must answer to `pull(after, limit, exclude)`, worked out from the model. */
function expectedPage(model: Model, after: number, limit: number, exclude: readonly string[]) {
  const due = [...model.values()]
    .filter((row) => row.seq > after && !exclude.includes(row.collection))
    .toSorted((a, b) => a.seq - b.seq);
  const taken: Row[] = [];
  let bytes = 0;
  for (const row of due) {
    const size = row.payload === null ? 0 : utf8(row.payload);
    if (taken.length === limit || (taken.length > 0 && bytes + size > LIMITS.maxPullBytes)) break;
    bytes += size;
    taken.push(row);
  }
  return {
    records: taken.map((row) => [row.collection, row.id, row.seq, row.rev, row.deleted, fingerprint(row.payload)]),
    has_more: due.length > taken.length,
    next_after: taken.at(-1)?.seq ?? after,
  };
}

interface PageShape {
  records: readonly Page["records"][number][];
  has_more: boolean;
  next_after: number;
}

function shape(page: PageShape) {
  return {
    records: page.records.map((row) => [row.collection, row.id, row.seq, row.rev, row.deleted, fingerprint(row.payload_json)]),
    has_more: page.has_more,
    next_after: page.next_after,
  };
}

function store(name: string) {
  return env.OWNER_STORE.get(env.OWNER_STORE.idFromName(name));
}

type Store = ReturnType<typeof store>;

/** Pull from the mirror's cursor until the store says there is no more, as the Mac does. */
async function sync(stub: Store, model: Model, mirror: Mirror, exclude: readonly string[], next: () => number) {
  let pages = 0;
  for (;;) {
    const limit = LIMIT_CHOICES[Math.floor(next() * LIMIT_CHOICES.length)] ?? 1;
    const after = mirror.cursor;
    const page = await stub.pull(after, limit, exclude);
    if ("gone" in page) throw new Error("store unexpectedly wiped");
    expect(shape(page), `pull(${after}, ${limit}, [${exclude.join(", ")}])`).toEqual(expectedPage(model, after, limit, exclude));
    // The Mac stops on an empty page, so more must never come with nothing.
    expect(page.has_more && page.records.length === 0, `pull(${after}, ${limit}) said more with nothing`).toBe(false);
    for (const row of page.records) {
      mirror.rows.set(key(row.collection, row.id), {
        collection: row.collection,
        id: row.id,
        rev: row.rev,
        seq: row.seq,
        deleted: row.deleted,
        payload: row.payload_json,
      });
    }
    mirror.cursor = page.next_after;
    pages += 1;
    if (!page.has_more || page.records.length === 0) return pages;
    if (pages > model.size + 2) throw new Error(`pull(${after}, ${limit}) never reached the end`);
  }
}

/** The rows a fully synced Mac holds, in the order the store wrote them, without seqs. */
function held(rows: Iterable<Row>, exclude: readonly string[]) {
  return [...rows]
    .filter((row) => !exclude.includes(row.collection))
    .toSorted((a, b) => a.seq - b.seq)
    .map((row) => [row.collection, row.id, row.rev, row.deleted, fingerprint(row.payload)]);
}

const fresh = (): Mirror => ({ cursor: 0, rows: new Map() });

describe("an owner store's pull under random histories with shared skills", () => {
  for (const profile of PROFILES) {
    it(`gives every other record exactly what a store without skills gives: ${profile.name} (seed ${profile.seed})`, async () => {
      const next = random(profile.seed);
      const withSkills = store(`fuzz_with_${profile.seed}`);
      const without = store(`fuzz_without_${profile.seed}`);
      const modelWith: Model = new Map();
      const modelWithout: Model = new Map();
      const macWith = fresh();
      const macWithout = fresh();
      let skillWrites = 0;

      for (let batch = 0; batch < profile.batches; batch += 1) {
        const { skills, changes } = batchFor(modelWith, profile, next);
        if (changes.length === 0) continue;
        const results = await withSkills.push(skills ? SKILLS : PLAIN, changes);
        if ("gone" in results) throw new Error("store unexpectedly wiped");
        record(modelWith, changes, results);
        if (skills) {
          skillWrites += changes.length;
        } else {
          // The twin takes the same change and must land it at the same rev.
          const twin = await without.push(PLAIN, changes);
          if ("gone" in twin) throw new Error("twin unexpectedly wiped");
          expect(outcome(twin)).toEqual(outcome(results));
          record(modelWithout, changes, twin);
        }
        if (next() < 0.15) {
          await sync(withSkills, modelWith, macWith, MAC_EXCLUDES, next);
          await sync(without, modelWithout, macWithout, MAC_EXCLUDES, next);
        }
      }
      await sync(withSkills, modelWith, macWith, MAC_EXCLUDES, next);
      await sync(without, modelWithout, macWithout, MAC_EXCLUDES, next);

      // The history really mixed skills in, and the big profiles really hit the byte limit.
      expect(skillWrites).toBeGreaterThan(0);
      const other = held(modelWith.values(), MAC_EXCLUDES);
      expect(other.length).toBeGreaterThan(0);
      if (profile.big > 0.5) {
        const bytes = [...modelWith.values()]
          .filter((row) => row.collection !== SKILL && row.payload !== null)
          .reduce((sum, row) => sum + utf8(row.payload ?? ""), 0);
        expect(bytes).toBeGreaterThan(LIMITS.maxPullBytes);
        const first = expectedPage(modelWith, 0, 500, MAC_EXCLUDES);
        expect(first.has_more && first.records.length < 500, "the first page is cut by bytes").toBe(true);
      }

      // A Mac that synced along the way holds every other record, and nothing else.
      expect(held(macWith.rows.values(), [])).toEqual(other);
      // It holds exactly what a Mac of the store that never had a skill holds.
      expect(held(macWith.rows.values(), [])).toEqual(held(macWithout.rows.values(), []));
      expect(held(modelWithout.values(), [])).toEqual(other);

      // A new Mac starting from nothing gets the same.
      const newMac = fresh();
      await sync(withSkills, modelWith, newMac, MAC_EXCLUDES, next);
      expect(held(newMac.rows.values(), [])).toEqual(other);

      // A pull that excludes nothing still returns every record, skills too.
      const everything = fresh();
      await sync(withSkills, modelWith, everything, [], next);
      expect(held(everything.rows.values(), [])).toEqual(held(modelWith.values(), []));
    }, 300_000);
  }
});
