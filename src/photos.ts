import { createHash } from "node:crypto";
import sharp from "sharp";
import type { PortalListing } from "@prisma/client";
import { fetchImage } from "./network";
import { allowedPhotos, fetchGalleries, photoAddressKey, providers, type BrowserOptions, type Listing, type ProviderId } from "./providers";

export const photoVersion = "phash-dct64-v2";
const size = 32;
const basis = Array.from({ length: 8 }, (_, f) =>
  Array.from({ length: size }, (_, i) => Math.cos(((2 * i + 1) * f * Math.PI) / (2 * size))));

export async function perceptualHash(input: Buffer, fit: "fill" | "cover" = "fill"): Promise<string> {
  const { data } = await sharp(input, { limitInputPixels: 24_000_000 })
    .rotate().resize(size, size, { fit, position: "centre" }).flatten({ background: "#ffffff" })
    .greyscale().removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const horizontal = Array.from({ length: size }, (_, y) =>
    basis.map((row) => row.reduce((sum, weight, x) => sum + weight * data[y * size + x], 0)));
  const coefficients = basis.flatMap((column) =>
    basis.map((_, u) => column.reduce((sum, weight, y) => sum + weight * horizontal[y][u], 0)));
  const sorted = coefficients.slice(1).sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  return coefficients.reduce((bits, value, i) => (bits << 1n) | (i > 0 && value > median ? 1n : 0n), 0n)
    .toString(16).padStart(16, "0");
}

export function distance(a: string, b: string): number {
  let value = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let bits = 0;
  while (value) {
    value &= value - 1n;
    bits++;
  }
  return bits;
}

export type PhotoVariants = { hash: string; center?: string };
export async function fingerprints(bytes: Buffer): Promise<PhotoVariants> {
  const [hash, center] = await Promise.all([perceptualHash(bytes), perceptualHash(bytes, "cover")]);
  return { hash, center };
}

function variantDistance(a: PhotoVariants, b: PhotoVariants): number {
  return Math.min(distance(a.hash, b.hash),
    a.center && b.center ? distance(a.center, b.center) : 64,
    a.center ? distance(a.center, b.hash) : 64,
    b.center ? distance(a.hash, b.center) : 64);
}

export function matchPhotos(
  left: string[], right: string[], leftCenters: Record<string, string> = {}, rightCenters: Record<string, string> = {},
) {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  const assigned = new Map<number, number>();
  const photoDistance = (hash: string, other: string) =>
    variantDistance({ hash, center: leftCenters[hash] }, { hash: other, center: rightCenters[other] });
  const edges = a.map((hash) => b.map((other, index) => ({ index, score: photoDistance(hash, other) }))
    .filter(({ score }) => score <= 8).sort((x, y) => x.score - y.score || x.index - y.index));
  function assign(i: number, visited: Set<number>): boolean {
    for (const { index } of edges[i]) {
      if (visited.has(index)) continue;
      visited.add(index);
      const previous = assigned.get(index);
      if (previous === undefined || assign(previous, visited)) {
        assigned.set(index, i);
        return true;
      }
    }
    return false;
  }
  a.forEach((_, i) => assign(i, new Set()));
  const pairs = [...assigned].map(([j, i]) => [a[i], b[j]]);
  const distances = pairs.map(([x, y]) => photoDistance(x, y));
  const ratio = pairs.length / (Math.min(a.length, b.length) || 1);
  return { pairs, distances, ratio, match: pairs.length >= 3 && ratio >= 0.7 };
}

export type PhotoSample = { version: string; hashes: string[]; assets: string[]; centers?: Record<string, string>; expanded: boolean };
export const listingKey = (listing: { provider: string; externalId: string }) => `${listing.provider}:${listing.externalId}`;

export function catalogueAsset(url: string): string | undefined {
  const parsed = new URL(url);
  if (parsed.hostname !== "static.fotocasa.es" ||
      !/^\/images\/ads\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(parsed.pathname)) return;
  return createHash("sha256").update(parsed.hostname + parsed.pathname.toLowerCase()).digest("hex");
}

export function readSample(raw: unknown): PhotoSample | undefined {
  if (!raw || typeof raw !== "object") return;
  const sample = raw as Partial<PhotoSample>;
  if ((sample.version === photoVersion || sample.version === "phash-dct64-v1") && Array.isArray(sample.hashes) &&
      sample.hashes.every((hash) => typeof hash === "string" && /^[\da-f]{16}$/.test(hash))) {
    const assets = Array.isArray(sample.assets) ? sample.assets.filter((asset) =>
      typeof asset === "string" && /^[\da-f]{64}$/.test(asset)).slice(0, 8) : [];
    const centers = Object.fromEntries(Object.entries(sample.centers ?? {}).filter(([key, value]) =>
      /^[\da-f]{16}$/.test(key) && typeof value === "string" && /^[\da-f]{16}$/.test(value)));
    return { version: photoVersion, hashes: sample.hashes.slice(0, 8), assets, centers, expanded: sample.expanded === true };
  }
}

type Comparable = { operation?: string | null; area?: number | null; location?: string | null };
export function compatible(a: Comparable, b: Comparable): boolean {
  return !(a.operation && b.operation && a.operation !== b.operation) &&
    !(a.location && b.location && a.location !== b.location) &&
    !(a.area && b.area && Math.abs(a.area - b.area) > Math.max(12, Math.min(a.area, b.area) * 0.2));
}

type PhotoListing = Comparable & { provider: string; externalId: string; price?: number | null };

export function sameSyndicatedReference(a: PhotoListing, b: PhotoListing): boolean {
  const [idealista, yaencontre] = a.provider === "idealista" ? [a, b] : [b, a];
  return idealista.provider === "idealista" && yaencontre.provider === "yaencontre" &&
    /^\d{8,10}$/.test(idealista.externalId) &&
    /^\d+-\d{8,10}$/.test(yaencontre.externalId) &&
    yaencontre.externalId.split("-")[1] === idealista.externalId &&
    Boolean(idealista.price && idealista.price === yaencontre.price);
}

export function corroboratedPhoto(
  a: PhotoListing, left: string[], b: PhotoListing, right: string[],
  leftCenters?: Record<string, string>, rightCenters?: Record<string, string>,
) {
  const gallery = matchPhotos(left, right, leftCenters, rightCenters);
  if (gallery.match) return { method: "gallery", pairs: gallery.pairs, ratio: gallery.ratio };
  const strong = gallery.pairs.filter((_, i) => gallery.distances[i] <= 4);
  const sameSizeAndPrice = a.price && a.price === b.price && a.area && b.area && Math.abs(a.area - b.area) <= 1;
  if (strong.length && (sameSyndicatedReference(a, b) || sameSizeAndPrice)) {
    return { method: "corroborated-photo", pairs: strong, ratio: gallery.ratio };
  }
  if (sameSizeAndPrice && leftCenters && rightCenters) {
    for (const x of [...left].sort()) {
      for (const y of [...right].sort()) {
        const xCenter = leftCenters[x];
        const yCenter = rightCenters[y];
        if (xCenter && yCenter && distance(xCenter, yCenter) <= 12 && distance(x, y) <= 16) {
          return {
            method: "corroborated-crop", pairs: [[x, y]],
            ratio: 1 / Math.min(new Set(left).size, new Set(right).size),
          };
        }
      }
    }
  }
}

export async function preparePhotos(
  listings: Listing[], stored: PortalListing[], options: BrowserOptions, budget: number,
  detailLimit: number, enabledPairs?: ReadonlySet<string>, captured = new Map<string, PhotoVariants>(),
): Promise<Map<string, { signature: string; sample: PhotoSample }>> {
  const existing = new Map(stored.map((listing) => [listingKey(listing), listing]));
  const prepared = new Map<string, { signature: string; sample: PhotoSample }>();
  const downloads = new Map<string, PhotoVariants | undefined>();
  const unique = [...new Map(listings.map((listing) => [listingKey(listing), listing])).values()];
  const pending: Array<{ listing: Listing; signature: string; sample: PhotoSample }> = [];
  for (const listing of unique) {
    const key = listingKey(listing);
    const signature = createHash("sha256").update(listing.photoUrls.join("\n")).digest("hex");
    const previous = existing.get(key);
    const cached = previous?.photoSignature === signature ? readSample(previous.photoHashes) : undefined;
    const assets = [...new Set(listing.photoUrls.map(catalogueAsset).filter((asset): asset is string => Boolean(asset)))];
    const sample: PhotoSample = cached
      ? { ...cached, assets: [...new Set([...assets, ...cached.assets])].slice(0, 8) }
      : { version: photoVersion, hashes: [], assets, expanded: false };
    if (cached || assets.length) prepared.set(key, { signature, sample });
    if (!cached || sample.hashes.length < Math.min(listing.photoUrls.length, 3) ||
        sample.hashes.some((hash) => !sample.centers?.[hash])) {
      pending.push({ listing, signature, sample });
    }
  }

  async function addPhoto(url: string, provider: ProviderId, sample: PhotoSample): Promise<void> {
    const browserPhoto = captured.get(photoAddressKey(url));
    if (!browserPhoto && !downloads.has(url) && budget > 0) {
      budget--;
      try {
        const bytes = await fetchImage(url, providers[provider].imageHosts);
        downloads.set(url, bytes ? await fingerprints(bytes) : undefined);
      } catch {
        downloads.set(url, undefined);
      }
    }
    const photo = browserPhoto ?? downloads.get(url);
    if (!photo) return;
    const key = sample.hashes.find((value) => distance(value, photo.hash) <= 2) ?? photo.hash;
    if (!sample.hashes.includes(key) && sample.hashes.length < 8) sample.hashes.push(key);
    if (photo.center && sample.hashes.includes(key)) (sample.centers ??= {})[key] = photo.center;
  }

  const queues = (Object.keys(providers) as ProviderId[]).map((provider) =>
    pending.filter((item) => item.listing.provider === provider));
  const ordered = Array.from({ length: Math.max(...queues.map((queue) => queue.length)) }, (_, index) =>
    queues.flatMap((queue) => queue[index] ? [queue[index]] : [])).flat();
  const reserve = detailLimit ? Math.floor(budget / 3) : 0;
  // Sample cover photos across providers before spending the budget on one gallery.
  for (let index = 0; index < 3; index++) {
    for (const item of ordered) {
      const url = item.listing.photoUrls[index];
      if (!url || (budget <= reserve && !captured.has(photoAddressKey(url)))) continue;
      await addPhoto(url, item.listing.provider, item.sample);
      if (item.sample.hashes.length) prepared.set(listingKey(item.listing), { signature: item.signature, sample: item.sample });
    }
  }

  const ranked = unique.map((listing) => {
    let score = 0;
    for (const other of unique) {
      if (listing.provider === other.provider || !compatible(listing, other) ||
          (enabledPairs && !enabledPairs.has([listing.provider, other.provider].sort().join(":")))) continue;
      const a = prepared.get(listingKey(listing))?.sample;
      const b = prepared.get(listingKey(other))?.sample;
      const commonAsset = a?.assets.some((asset) => b?.assets.includes(asset)) && listing.price === other.price;
      if (commonAsset || corroboratedPhoto(listing, a?.hashes ?? [], other, b?.hashes ?? [], a?.centers, b?.centers)) continue;
      if (sameSyndicatedReference(listing, other)) score = Math.max(score, 3);
      else if (a?.hashes.some((hash) => b?.hashes.some((otherHash) => distance(hash, otherHash) <= 8))) {
        score = Math.max(score, 2);
      } else if (listing.area && other.area && Math.abs(listing.area - other.area) <= 3 &&
          listing.price && other.price && Math.abs(listing.price - other.price) / listing.price <= 0.08) {
        score = Math.max(score, 1);
      }
    }
    return { listing, score };
  }).filter(({ score }) => score > 0).sort((a, b) => b.score - a.score ||
    listingKey(a.listing).localeCompare(listingKey(b.listing), "en"));
  const candidates = ranked.map(({ listing }) => listing);
  for (const id of Object.keys(providers) as ProviderId[]) {
    if (budget <= 0 || !detailLimit) break;
    const needed = candidates.filter((listing) => {
      const sample = prepared.get(listingKey(listing))?.sample;
      return listing.provider === id && !sample?.expanded;
    }).slice(0, detailLimit);
    if (!needed.length) continue;
    const galleries = await fetchGalleries(id, needed.map(({ url }) => url), options).catch(() => new Map<string, string[]>());
    for (const listing of needed) {
      const urls = galleries.get(listing.url);
      if (!urls?.length || budget <= 0) continue;
      const key = listingKey(listing);
      const signature = createHash("sha256").update(listing.photoUrls.join("\n")).digest("hex");
      const sample = prepared.get(key)?.sample ?? { version: photoVersion, hashes: [], assets: [], expanded: false };
      for (const url of allowedPhotos(id, urls)) {
        if (budget <= 0 || sample.hashes.length >= 8) break;
        await addPhoto(url, id, sample);
      }
      sample.expanded = sample.hashes.length >= 3;
      if (sample.hashes.length) prepared.set(key, { signature, sample });
    }
  }
  return prepared;
}
