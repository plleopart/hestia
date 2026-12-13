import { Prisma, PrismaClient, type PortalListing, type SearchSource } from "@prisma/client";
import { fetchListings, photoAddressKey, type BrowserOptions, type Listing, type Result } from "./providers";
import { compatible, corroboratedPhoto, fingerprints, listingKey, photoVersion, preparePhotos, readSample, type PhotoVariants } from "./photos";

type Tx = Prisma.TransactionClient;
type Source = SearchSource & { search: { name: string } };
export type Batch = { source: Source; result: Result; startedAt: Date; finishedAt: Date };
type Trigger = { searchId?: number; scheduledDate?: string; requestingChat?: string };
export type RunSummary = {
  id: number;
  searches: number;
  completedSearches: number;
  sources: number;
  completedSources: number;
  properties: number;
  newProperties: number;
  disappearances: number;
  errors: string[];
};
type Link = { provider: string; url: string; price: number | null };
export type EventPayload = {
  title?: string;
  searches: string[];
  provider?: string;
  visibleOn?: string[];
  area?: number | null;
  rooms?: number | null;
  location?: string | null;
  links?: Link[];
  summary?: RunSummary;
};
type Draft = { key: string; kind: "new" | "portal-missing" | "all-missing" | "summary" | "source-error"; propertyId?: number; payload: EventPayload };
type PhotoData = Awaited<ReturnType<typeof preparePhotos>>;
const observationKey = (sourceId: number, listingId: number) => `${sourceId}:${listingId}`;
const sortedUnique = <T>(values: Iterable<T>) => [...new Set(values)].sort();

export async function recoverRuns(db: PrismaClient): Promise<void> {
  const finishedAt = new Date();
  await db.$transaction([
    db.sourceExecution.updateMany({ where: { status: "running" }, data: { status: "interrupted", finishedAt, reason: "Interrupted by restart" } }),
    db.run.updateMany({ where: { status: "running" }, data: { status: "interrupted", finishedAt } }),
  ]);
}

export class Monitor {
  private active?: Promise<RunSummary | undefined>;

  constructor(
    private readonly db: PrismaClient,
    private readonly browser: BrowserOptions,
    private readonly recipients: readonly string[],
    private readonly photoBudget = 320,
    private readonly detailLimit = 8,
    private readonly matchingPairs?: ReadonlySet<string>,
  ) {}

  get busy() { return Boolean(this.active); }
  wait() { return this.active; }

  async run(trigger: Trigger = {}): Promise<RunSummary | undefined> {
    if (this.active) return;
    this.active = this.execute(trigger);
    try { return await this.active; }
    finally { this.active = undefined; }
  }

  private async execute(trigger: Trigger): Promise<RunSummary | undefined> {
    const sources = await this.db.searchSource.findMany({
      where: {
        archivedAt: null, enabled: true, searchId: trigger.searchId,
        search: { enabled: true, archivedAt: null },
      },
      include: { search: { select: { name: true } } },
      orderBy: [{ searchId: "asc" }, { id: "asc" }],
    });
    const run = await this.db.$transaction(async (tx) => {
      if (trigger.scheduledDate) {
        const settings = await tx.settings.findUniqueOrThrow({ where: { id: 1 } });
        if (!settings.enabled || settings.lastScheduledDate === trigger.scheduledDate) return;
        await tx.settings.update({ where: { id: 1 }, data: { lastScheduledDate: trigger.scheduledDate } });
      }
      return tx.run.create({
        data: {
          trigger: trigger.scheduledDate ? "scheduled" : "manual",
          scheduledDate: trigger.scheduledDate,
          executions: { create: sources.map(({ id }) => ({ sourceId: id })) },
        },
      });
    });
    if (!run) return;
    try {
      const cached = new Map<string, Result>();
      const deferrals = new Map<string, Date>();
      const batches: Batch[] = [];
      const photoProviders = this.matchingPairs && new Set([...this.matchingPairs].flatMap((pair) => pair.split(":")));
      const captured = new Map<string, PhotoVariants>();
      const captureLimit = (!photoProviders || photoProviders.has("yaencontre")) ? Math.min(this.photoBudget, 72) : 0;
      const captureRequests = new Set<string>();
      const browser: BrowserOptions = {
        ...this.browser,
        capture: captureLimit ? {
          limit: captureLimit,
          image: async (url, bytes) => {
            const key = photoAddressKey(url);
            if (captureRequests.has(key) || captureRequests.size >= captureLimit) return;
            captureRequests.add(key);
            try { captured.set(key, await fingerprints(bytes)); }
            catch { captureRequests.delete(key); }
          },
        } : undefined,
      };
      for (const source of sources) {
        const startedAt = new Date();
        let result = cached.get(source.url);
        if (!result) {
          const previous = await this.db.sourceExecution.findFirst({
            where: { source: { provider: source.provider }, retryAt: { gt: startedAt } },
            select: { retryAt: true },
            orderBy: { retryAt: "desc" },
          });
          const until = deferrals.get(source.provider) ?? previous?.retryAt;
          if (until && until > startedAt) {
            result = { complete: false, listings: [], pages: 0, reason: "Portal asked to retry later", retryAt: until, deferred: true };
          } else {
            result = await fetchListings(source.url, browser);
            if (result.retryAt) deferrals.set(source.provider, result.retryAt);
          }
          cached.set(source.url, result);
        }
        batches.push({ source, result, startedAt, finishedAt: new Date() });
      }
      const listings = batches.flatMap(({ result }) => result.complete ? result.listings : []);
      const before = await this.db.portalListing.findMany();
      const eligible = photoProviders ? listings.filter(({ provider }) => photoProviders.has(provider)) : listings;
      const photos = await preparePhotos(eligible, before, browser, this.photoBudget, this.detailLimit, this.matchingPairs, captured);
      return await this.db.$transaction(
        (tx) => reconcile(tx, run.id, batches, photos, this.recipients, trigger.requestingChat, this.matchingPairs),
        { timeout: 90_000 },
      );
    } catch (error) {
      const finishedAt = new Date();
      await this.db.$transaction([
        this.db.sourceExecution.updateMany({
          where: { runId: run.id, status: "running" },
          data: { status: "interrupted", finishedAt, reason: "Run did not finish" },
        }),
        this.db.run.update({ where: { id: run.id }, data: { status: "failed", finishedAt } }),
      ]);
      throw error;
    }
  }
}

async function saveListing(tx: Tx, listing: Listing, now: Date, photos: PhotoData): Promise<PortalListing> {
  const where = { provider_externalId: { provider: listing.provider, externalId: listing.externalId } };
  const previous = await tx.portalListing.findUnique({ where });
  const sample = photos.get(listingKey(listing));
  const data = {
    title: listing.title, url: listing.url, price: listing.price, area: listing.area,
    rooms: listing.rooms, location: listing.location, operation: listing.operation,
    lastSeenAt: now, photoSignature: sample?.signature, photoHashes: sample?.sample,
  };
  const row = previous
    ? await tx.portalListing.update({ where, data })
    : await tx.portalListing.create({
      data: { ...data, provider: listing.provider, externalId: listing.externalId, property: { create: { firstSeenAt: now } } },
    });
  if (listing.price !== undefined && previous?.price !== listing.price) {
    await tx.priceHistory.create({ data: { listingId: row.id, observedAt: now, price: listing.price } });
  }
  return row;
}

async function matchProperties(tx: Tx, touched: Map<string, PortalListing>, enabledPairs?: ReadonlySet<string>): Promise<void> {
  if (enabledPairs && !enabledPairs.size) return;
  type Evidence = { left: number; right: number; method: string; pairs: string[][]; ratio: number };
  // Resolve exact catalogue references first. A weaker neighbor cannot veto a unique shared asset.
  for (const useCatalogue of [true, false]) {
    const all = await tx.portalListing.findMany({ orderBy: { id: "asc" } });
    const samples = all.flatMap((listing) => {
      const sample = readSample(listing.photoHashes);
      return sample && (useCatalogue ? sample.assets.length : sample.hashes.length) ? [{ listing, sample }] : [];
    });
    const assetUse = new Map<string, number>();
    for (const { listing, sample } of samples) {
      for (const asset of new Set(sample.assets)) {
        const key = `${listing.provider}:${asset}`;
        assetUse.set(key, (assetUse.get(key) ?? 0) + 1);
      }
    }
    const edges = new Map<number, Map<number, Evidence>>();
    for (const [index, a] of samples.entries()) {
      for (const b of samples.slice(index + 1)) {
        const x = a.listing;
        const y = b.listing;
        if (x.provider === y.provider || x.propertyId === y.propertyId || !compatible(x, y) ||
            (enabledPairs && !enabledPairs.has([x.provider, y.provider].sort().join(":"))) ||
            (!touched.has(listingKey(x)) && !touched.has(listingKey(y)))) continue;
        const shared = useCatalogue && x.price !== null && x.price === y.price
          ? a.sample.assets.find((asset) => b.sample.assets.includes(asset) &&
            assetUse.get(`${x.provider}:${asset}`) === 1 && assetUse.get(`${y.provider}:${asset}`) === 1)
          : undefined;
        const match = useCatalogue
          ? shared && { method: "unique-catalogue-image", pairs: [[shared, shared]], ratio: 1 }
          : corroboratedPhoto(x, a.sample.hashes, y, b.sample.hashes, a.sample.centers, b.sample.centers);
        if (!match) continue;
        const evidence = { left: x.id, right: y.id, ...match };
        for (const [from, to] of [[x.propertyId, y.propertyId], [y.propertyId, x.propertyId]]) {
          if (!edges.has(from)) edges.set(from, new Map());
          const map = edges.get(from)!;
          if ((map.get(to)?.ratio ?? -1) < match.ratio) map.set(to, evidence);
        }
      }
    }

    const seen = new Set<number>();
    for (const id of edges.keys()) {
      if (seen.has(id)) continue;
      const pending = [id];
      const parentEvidence = new Map<number, Evidence>();
      seen.add(id);
      for (const member of pending) {
        for (const [neighbor, evidence] of edges.get(member)!) {
          if (!seen.has(neighbor)) {
            seen.add(neighbor);
            pending.push(neighbor);
            parentEvidence.set(neighbor, evidence);
          }
        }
      }
      const members = all.filter((listing) => pending.includes(listing.propertyId));
      const providerOwner = new Map<string, number>();
      const competing = members.some(({ provider, propertyId }) => {
        const owner = providerOwner.get(provider);
        providerOwner.set(provider, propertyId);
        return owner !== undefined && owner !== propertyId;
      });
      if (competing || members.some((a) => members.some((b) => !compatible(a, b)))) continue;
      const [canonical, ...aliases] = [...pending].sort((a, b) => a - b);
      for (const alias of aliases) {
        await tx.property.updateMany({ where: { OR: [{ id: alias }, { mergedIntoId: alias }] }, data: { mergedIntoId: canonical } });
      }
      for (const evidence of parentEvidence.values()) {
        await tx.propertyMatch.create({ data: { propertyId: canonical, evidence: { version: photoVersion, ...evidence } } });
      }
      await tx.portalListing.updateMany({ where: { propertyId: { in: aliases } }, data: { propertyId: canonical } });
      for (const item of touched.values()) if (aliases.includes(item.propertyId)) item.propertyId = canonical;
    }
  }
}

async function collectAbsences(
  tx: Tx, runId: number, now: Date, batches: Batch[], touched: Map<string, PortalListing>, known: Set<number>,
) {
  const absences = new Set<string>();
  const affected = new Set<number>();
  const discovered = new Map<number, Set<string>>();

  for (const { source, result, startedAt, finishedAt } of batches) {
    const exec = { runId_sourceId: { runId, sourceId: source.id } };
    if (!result.complete) {
      await tx.sourceExecution.update({ where: exec, data: {
        status: result.deferred ? "deferred" : "failed", startedAt, finishedAt, reason: result.reason, retryAt: result.retryAt,
      } });
      continue;
    }
    const listings = result.listings.map((item) => touched.get(listingKey(item))!);
    const ids = listings.map(({ id }) => id);
    let newCount = 0;
    for (const listing of listings) {
      if (source.initializedAt && !known.has(listing.propertyId)) {
        if (!discovered.has(listing.propertyId)) discovered.set(listing.propertyId, new Set());
        discovered.get(listing.propertyId)!.add(source.search.name);
        newCount++;
      }
      await tx.sourceListing.upsert({
        where: { sourceId_listingId: { sourceId: source.id, listingId: listing.id } },
        create: { sourceId: source.id, listingId: listing.id, firstSeenAt: now, lastSeenAt: now, lastRunId: runId },
        update: { lastSeenAt: now, lastRunId: runId, misses: 0 },
      });
    }
    const missing = await tx.sourceListing.findMany({
      where: { sourceId: source.id, listingId: { notIn: ids }, misses: { lt: 2 } },
      include: { listing: { select: { propertyId: true } } },
    });
    for (const row of missing) {
      await tx.sourceListing.update({
        where: { sourceId_listingId: { sourceId: row.sourceId, listingId: row.listingId } },
        data: { lastRunId: runId, misses: row.misses + 1 },
      });
      if (row.misses === 1) {
        affected.add(row.listing.propertyId);
        absences.add(observationKey(row.sourceId, row.listingId));
      }
    }
    if (!source.initializedAt) await tx.searchSource.update({ where: { id: source.id }, data: { initializedAt: now } });
    await tx.sourceExecution.update({ where: exec, data: { status: "complete", startedAt, finishedAt, count: ids.length, newCount } });
  }
  return { affected, absences, discovered };
}

function listingPayload(listing: PortalListing, searches: string[], links: PortalListing[]): EventPayload {
  return {
    title: listing.title, searches, area: listing.area, rooms: listing.rooms, location: listing.location,
    links: links.map(({ provider, url, price }) => ({ provider, url, price })),
  };
}

async function availabilityEvents(tx: Tx, runId: number, affected: Set<number>, absences: Set<string>): Promise<Draft[]> {
  const events = new Map<string, Draft>();
  if (!affected.size) return [];
  const observations = await tx.sourceListing.findMany({
    where: {
      listing: { propertyId: { in: [...affected] } },
      source: { archivedAt: null, search: { archivedAt: null, enabled: true } },
    },
    include: { listing: true, source: { include: { search: true } } },
  });
  const scopes = new Map<string, typeof observations>();
  for (const row of observations) {
    const key = `${row.listing.propertyId}:${row.source.searchId}`;
    if (!scopes.has(key)) scopes.set(key, []);
    scopes.get(key)!.push(row);
  }
  for (const rows of scopes.values()) {
    const portalRows = new Map<string, typeof rows>();
    for (const row of rows) {
      if (!portalRows.has(row.listing.provider)) portalRows.set(row.listing.provider, []);
      portalRows.get(row.listing.provider)!.push(row);
    }
    const confirmed = [...portalRows].filter(([, pairs]) => pairs.every((row) => row.misses >= 2 && row.source.enabled));
    const changed = confirmed.filter(([, pairs]) => pairs.some((row) => absences.has(observationKey(row.sourceId, row.listingId))));
    if (!changed.length) continue;
    const kind = confirmed.length === portalRows.size ? "all-missing" : "portal-missing";
    const name = rows[0].source.search.name;
    const listing = rows[0].listing;
    const visibleOn = sortedUnique(rows.filter((row) => row.lastRunId === runId && row.misses === 0)
      .map((row) => row.listing.provider));
    for (const provider of kind === "all-missing" ? [undefined] : changed.map(([id]) => id)) {
      const key = `missing:${runId}:${listing.propertyId}:${provider ?? "all"}`;
      const existing = events.get(key);
      if (existing) {
        existing.payload.searches = sortedUnique([...existing.payload.searches, name]);
        const formerlyVisible = existing.payload.visibleOn ?? [];
        existing.payload.visibleOn = formerlyVisible.filter((id) => visibleOn.includes(id));
      } else {
        events.set(key, { key, kind, propertyId: listing.propertyId, payload: { title: listing.title, searches: [name], provider, visibleOn } });
      }
    }
  }
  return [...events.values()];
}

export async function reconcile(
  tx: Tx, runId: number, batches: Batch[], photos: PhotoData, recipients: readonly string[], requestingChat?: string,
  matchingPairs?: ReadonlySet<string>,
): Promise<RunSummary> {
  const now = new Date();
  const active = new Set((await tx.searchSource.findMany({
    where: {
      id: { in: batches.map(({ source }) => source.id) }, enabled: true, archivedAt: null,
      search: { enabled: true, archivedAt: null },
    },
    select: { id: true },
  })).map(({ id }) => id));
  await tx.sourceExecution.updateMany({
    where: { runId, sourceId: { notIn: [...active] } },
    data: { status: "skipped", finishedAt: now, reason: "Source configuration changed" },
  });
  batches = batches.filter(({ source }) => active.has(source.id));
  const existing = (await tx.property.findMany({ where: { mergedIntoId: null }, select: { id: true } })).map(({ id }) => id);
  const touched = new Map<string, PortalListing>();
  for (const { result } of batches) {
    if (!result.complete) continue;
    for (const listing of result.listings) {
      const key = listingKey(listing);
      if (!touched.has(key)) touched.set(key, await saveListing(tx, listing, now, photos));
    }
  }
  await matchProperties(tx, touched, matchingPairs);
  const known = new Set((await tx.property.findMany({
    where: { id: { in: existing } }, select: { id: true, mergedIntoId: true },
  })).map(({ id, mergedIntoId }) => mergedIntoId ?? id));
  const { affected, absences, discovered } = await collectAbsences(tx, runId, now, batches, touched, known);
  const events = await availabilityEvents(tx, runId, affected, absences);
  for (const [propertyId, searches] of discovered) {
    const listings = [...touched.values()].filter((item) => item.propertyId === propertyId);
    events.push({ key: `new:${propertyId}`, kind: "new", propertyId, payload: listingPayload(listings[0], sortedUnique(searches), listings) });
  }
  const sourcesComplete = batches.filter(({ result }) => result.complete).length;
  const incompleteSearches = new Set(batches.filter(({ result }) => !result.complete).map(({ source }) => source.searchId));
  const searches = new Set(batches.map(({ source }) => source.searchId)).size;
  const summary: RunSummary = {
    id: runId, searches, completedSearches: searches - incompleteSearches.size,
    sources: batches.length, completedSources: sourcesComplete,
    properties: new Set([...touched.values()].map(({ propertyId }) => propertyId)).size,
    newProperties: discovered.size, disappearances: events.length - discovered.size,
    errors: batches.filter(({ result }) => !result.complete).map(({ source, result }) => `${source.search.name} · ${source.provider} · ${result.reason ?? "Incomplete results"}`),
  };
  if (events.length) events.unshift({ key: `summary:${runId}`, kind: "summary", payload: { searches: [], summary } });

  // Notify once at the second consecutive failure, until a complete run resets the sequence.
  for (const { source, result } of batches) {
    if (result.complete || result.deferred) continue;
    const previous = await tx.sourceExecution.findMany({
      where: { sourceId: source.id, runId: { lt: runId }, status: { in: ["failed", "complete"] } },
      orderBy: { runId: "desc" }, take: 2,
    });
    if (previous[0]?.status === "failed" && previous[1]?.status !== "failed") {
      events.push({ key: `error:${runId}:${source.id}`, kind: "source-error",
        payload: { searches: [source.search.name], provider: source.provider, summary } });
    }
  }
  for (const { key, kind, propertyId, payload } of events) {
    const chats = kind === "summary" ? recipients.filter((chat) => chat !== requestingChat) : recipients;
    await tx.propertyEvent.create({
      data: {
        key, kind, propertyId, runId, payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue,
        notifications: { create: chats.map((chatId) => ({ chatId })) },
      },
    });
  }
  await tx.run.update({
    where: { id: runId }, data: {
      finishedAt: new Date(), status: sourcesComplete === batches.length ? "complete" : sourcesComplete ? "partial" : "failed",
    },
  });
  return summary;
}
