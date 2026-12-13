import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { PrismaClient, type SearchSource } from "@prisma/client";
import { afterAll, beforeAll, expect, test } from "vitest";
import { localClock } from "../src/config";
import { type Batch, reconcile } from "../src/monitor";
import { catalogueAsset, corroboratedPhoto, listingKey, matchPhotos, photoVersion } from "../src/photos";
import { announcedTotal, normalizeSearch, retryAfter, type Listing } from "../src/providers";

let db: PrismaClient;
let directory: string;
const fotocasa = normalizeSearch("https://www.fotocasa.es/ca/comprar/habitatges/example-town/totes-les-zones/l");
const habitaclia = normalizeSearch("https://catala.habitaclia.com/comprar/habitatges/example-province/example-town/s");
const hashes = ["0000000000000000", "7fffffffffffffff", "5555555555555555"];
const testPrefix = join(process.cwd(), "prisma", ".tests-");

beforeAll(async () => {
  directory = await mkdtemp(testPrefix);
  const url = `file:./${basename(directory)}/state.db`;
  execFileSync(process.execPath, ["node_modules/prisma/build/index.js", "migrate", "deploy"], {
    env: { ...process.env, DATABASE_URL: url }, stdio: "pipe",
  });
  db = new PrismaClient({ datasourceUrl: url });
}, 25_000);

afterAll(async () => {
  await db?.$disconnect();
  if (directory && directory.startsWith(testPrefix)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function source(searchId: number, input: typeof fotocasa) {
  return db.searchSource.create({ data: { searchId, originalUrl: input.url, ...input } });
}

function listing(input: typeof fotocasa, externalId: string): Listing {
  return { provider: input.provider, externalId, url: input.url, title: "Test property", operation: "sale", photoUrls: [] };
}

async function execute(observations: Array<[SearchSource, Listing[] | null]>, photos: Parameters<typeof reconcile>[3] = new Map()) {
  const run = await db.run.create({
    data: { trigger: "manual", executions: { create: observations.map(([s]) => ({ sourceId: s.id })) } },
  });
  const now = new Date();
  const batches: Batch[] = [];
  for (const [source, listings] of observations) {
    batches.push({
      source: await db.searchSource.findUniqueOrThrow({ where: { id: source.id }, include: { search: true } }),
      result: { complete: listings !== null, reason: listings === null ? "Portal returned HTTP 403" : undefined, listings: listings ?? [], pages: 1 },
      startedAt: now, finishedAt: now,
    });
  }
  const summary = await db.$transaction((tx) => reconcile(tx, run.id, batches, photos, ["123456"]));
  const events = await db.propertyEvent.findMany({ where: { runId: run.id }, include: { notifications: true } });
  return { summary, events, kinds: events.filter((event) => event.kind !== "summary").map((event) => event.kind) };
}

test("groups portal listings and confirms disappearance once per episode", async () => {
  const search = await db.search.create({ data: { name: "Example town" } });
  const a = await source(search.id, fotocasa);
  const b = await source(search.id, habitaclia);
  const left = listing(fotocasa, "101");
  const right = listing(habitaclia, "202");
  const photos = new Map([left, right].map((item) => [listingKey(item), {
    signature: "test", sample: { version: photoVersion, hashes, assets: [], expanded: true },
  }]));
  const baseline = await execute([[a, [left]], [b, [right]]], photos);
  expect(baseline.summary.properties).toBe(1);
  expect(baseline.events).toHaveLength(0);
  expect(await db.propertyMatch.count()).toBe(1);

  expect((await execute([[a, []], [b, [right]]])).kinds).toEqual([]);
  expect((await execute([[a, null], [b, [right]]])).kinds).toEqual([]);
  const first = await execute([[a, []], [b, [right]]]);
  expect(first.kinds).toEqual(["portal-missing"]);
  expect(first.events.every((event) => event.notifications.length === 1)).toBe(true);
  expect((await execute([[a, []], [b, []]])).kinds).toEqual([]);
  expect((await execute([[a, []], [b, []]])).kinds).toEqual(["all-missing"]);
  expect((await execute([[a, []], [b, []]])).kinds).toEqual([]);
  expect((await execute([[a, [left]], [b, [right]]])).kinds).toEqual([]);
  expect((await execute([[a, []], [b, []]])).kinds).toEqual([]);
  expect((await execute([[a, []], [b, []]])).kinds).toEqual(["all-missing"]);
});

test("does not suppress discoveries when an overlapping source initializes in the same run", async () => {
  const first = await db.search.create({ data: { name: "New source" } });
  const second = await db.search.create({ data: { name: "Initialized source" } });
  const a = await source(first.id, fotocasa);
  const b = await source(second.id, fotocasa);
  await execute([[b, []]]);
  const ad = listing(fotocasa, "303");
  expect((await execute([[a, [ad]], [b, [ad]]])).kinds).toEqual(["new"]);
  expect((await execute([[a, [ad]], [b, [ad]]])).kinds).toEqual([]);
});

test("uses a unique shared catalogue photo but leaves reused assets and price-only matches unresolved", async () => {
  const search = await db.search.create({ data: { name: "Catalogue validation" } });
  const a = await source(search.id, fotocasa);
  const b = await source(search.id, habitaclia);
  const imageBase = "https://static.fotocasa.es/images/ads/00000000-0000-4000-8000-000000000001";
  expect(catalogueAsset(imageBase + "?rule=original")).toBe(catalogueAsset(imageBase + "?rule=web_370x277_ar"));
  const shared = catalogueAsset(imageBase)!;
  const reused = catalogueAsset("https://static.fotocasa.es/images/ads/00000000-0000-4000-8000-000000000002")!;
  const records = [
    { ...listing(fotocasa, "501"), price: 295000, asset: shared },
    { ...listing(habitaclia, "601"), price: 295000, asset: shared },
    { ...listing(fotocasa, "502"), price: 184000, asset: reused },
    { ...listing(fotocasa, "503"), price: 184000, asset: reused },
    { ...listing(habitaclia, "602"), price: 184000, asset: reused },
    { ...listing(habitaclia, "603"), price: 184000 },
  ];
  const photos = new Map(records.flatMap((item) => item.asset ? [[listingKey(item), {
    signature: "catalogue-test", sample: { version: photoVersion, hashes: [], assets: [item.asset], expanded: false },
  }]] as const : []));
  const check = await execute([[a, records.filter((x) => x.provider === "fotocasa")], [b, records.filter((x) => x.provider === "habitaclia")]], photos);
  expect(check.summary.properties).toBe(5);
  expect(check.events).toHaveLength(0);
});

test("preserves filters, rejects unsupported inputs and matches each photo at most once", () => {
  const input = normalizeSearch(fotocasa.url + "?sortType=price&maxPrice=200000#section");
  expect(input.url).toContain("?maxPrice=200000&sortType=price");
  expect(() => normalizeSearch("https://www.fotocasa.es@127.0.0.1/search")).toThrow();
  expect(() => normalizeSearch(fotocasa.url + "/2")).toThrow();
  expect(matchPhotos(hashes, [...hashes].reverse()).match).toBe(true);
  expect(matchPhotos([hashes[0], hashes[0], hashes[0]], hashes).match).toBe(false);
  expect(announcedTotal("No hem trobat cap resultat")).toBe(0);
  expect(announcedTotal("Just a moment...")).toBeUndefined();
  const now = new Date("2026-12-13T16:00:00Z");
  expect(retryAfter("900", now)?.toISOString()).toBe("2026-12-13T16:15:00.000Z");
  expect(retryAfter("Sun, 13 Dec 2026 15:59:00 GMT", now)).toBeUndefined();
  const original = { provider: "idealista", externalId: "123456789", price: 184000, area: 70 };
  const syndicated = { provider: "yaencontre", externalId: "10000-123456789", price: 184000 };
  expect(corroboratedPhoto(original, [hashes[1]], syndicated, [hashes[1]])?.method).toBe("corroborated-photo");
  expect(corroboratedPhoto(original, [hashes[1]], syndicated, [hashes[0]])).toBeUndefined();
  expect(corroboratedPhoto(original, [], syndicated, [])).toBeUndefined();
  expect(localClock(new Date("2026-03-29T01:15:00Z"), "Europe/Madrid")).toEqual({ date: "2026-03-29", time: "03:15" });
});

test("recovers a visually confirmed crop with corroboration and rejects the nearby same-price listing", () => {
  const idealista = { provider: "idealista", externalId: "123456789", price: 184000, area: 70 };
  const fotocasa = { provider: "fotocasa", externalId: "234567890", price: 184000, area: 70 };
  const a = "25da7ca4338a2fc8";
  const match = "3fd050a533af06e8";
  const control = "12ed58b6309d8771";
  const aCrop = { [a]: "28d65fec338320dc" };
  const matchCrop = { [match]: "29d74a6c3203e1fc" };
  expect(corroboratedPhoto(idealista, [a], fotocasa, [match], aCrop, matchCrop)?.method).toBe("corroborated-crop");
  expect(corroboratedPhoto(idealista, [a], { ...fotocasa, price: 185000 }, [match], aCrop, matchCrop)).toBeUndefined();
  expect(corroboratedPhoto(idealista, [a], { ...fotocasa, externalId: "234567891" }, [control],
    aCrop, { [control]: "35ca48b63d90e23e" })).toBeUndefined();
});
