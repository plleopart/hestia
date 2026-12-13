import { join } from "node:path";
import { mkdir } from "node:fs/promises";
import puppeteer, { type HTTPResponse, type Page } from "puppeteer-core";
import { publicAddress, trustedUrl } from "./network";

type Provider = {
  host: string;
  label: string;
  search: RegExp;
  page: RegExp;
  detail: RegExp;
  link: string;
  price: string;
  next: string;
  imageHosts: string[];
};

const nextLink = 'link[rel~="next"], a[rel~="next"]';
export const providers = {
  idealista: {
    host: "www.idealista.com", label: "Idealista",
    search: /^\/(?:geo\/)?(?:venta|alquiler)-viviendas\/[\w/-]+$/,
    page: /\/pagina-\d+(?:\.htm)?$/,
    detail: /^\/inmueble\/(\d+)\/?$/,
    link: 'article a.item-link[href*="/inmueble/"]',
    price: ".item-price",
    next: `${nextLink}, .pagination .next a, .pagination a.next`,
    imageHosts: ["img1.idealista.com", "img2.idealista.com", "img3.idealista.com", "img4.idealista.com"],
  },
  fotocasa: {
    host: "www.fotocasa.es", label: "Fotocasa",
    search: /^\/ca\/(?:comprar|llogar)\/habitatges\/[\w/-]+\/l$/,
    page: /\/\d+$/,
    detail: /^\/ca\/(?:comprar|llogar)\/vivenda\/([^/]+)\/(?:[^/]+\/)*(\d+)\/d\/?$/,
    link: "article h3 a[href]",
    price: ".text-display-3 > span:first-child",
    next: nextLink,
    imageHosts: ["static.fotocasa.es", "fotos.fotocasa.es", "multimedia.fotocasa.es"],
  },
  habitaclia: {
    host: "catala.habitaclia.com", label: "Habitaclia",
    search: /^\/(?:comprar|llogar)\/habitatges\/[\w/-]+\/s$/,
    page: /\/\d+$/,
    detail: /^\/(?:comprar|llogar)\/.*\/([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\/d\/?$/i,
    link: "article h3 a[href]",
    price: "span.text-display-4",
    next: `${nextLink}, a[aria-label="Següent"][href]`,
    imageHosts: ["static.fotocasa.es", "images.habitaclia.com", "static.habitaclia.com", "fotos.habitaclia.com", "img.habitaclia.com"],
  },
  yaencontre: {
    host: "ca.yaencontre.com", label: "Yaencontre",
    search: /^\/(?:venda|lloguer)\/[\w-]+\/[\w-]+(?:\/[ft]-[\w-]+)*$/,
    page: /\/(?:pagina-|pag-)?\d+$/,
    detail: /^\/(?:venda|lloguer)\/[^/]+\/immoble-(\d+-\d+)\/?$/,
    link: "article.real-estate-card h3 a[href]",
    price: ".price-wrapper > p.heading-text-m",
    next: `${nextLink}, .pagination a[aria-label="Següent"]`,
    imageHosts: ["media.yaencontre.com", "static.yaencontre.com", "images.yaencontre.com", "www.yaencontre.com"],
  },
} satisfies Record<string, Provider>;

export type ProviderId = keyof typeof providers;
export type Listing = {
  provider: ProviderId;
  externalId: string;
  url: string;
  title: string;
  price?: number;
  area?: number;
  rooms?: number;
  location?: string;
  operation: "sale" | "rent";
  photoUrls: string[];
};
export type Result = { complete: boolean; listings: Listing[]; reason?: string; pages: number; retryAt?: Date; deferred?: boolean };
export type BrowserOptions = {
  executable: string;
  storage: string;
  capture?: { limit: number; image: (url: string, bytes: Buffer) => Promise<void> };
};
const basePath = (path: string) => path.replace(/\/$/, "");
const positiveInt = (s?: string) => s && Number(s.replace(/\D/g, "")) > 0 ? Number(s.replace(/\D/g, "")) : undefined;
const pageParams = new Set(["page", "pagina", "pg", "p"]);
const maxPages = 15;

export function retryAfter(value: string | undefined, now: Date): Date | undefined {
  if (!value) return;
  const timestamp = /^\d+$/.test(value) ? now.getTime() + Number(value) * 1000 : Date.parse(value);
  if (Number.isFinite(timestamp) && timestamp > now.getTime() && timestamp <= 8.64e15) return new Date(timestamp);
}

class PortalHttpError extends Error {
  readonly retryAt?: Date;

  constructor(response: HTTPResponse) {
    const status = response.status();
    const headers = response.headers();
    super(`Portal returned HTTP ${status}${headers["cf-mitigated"] === "challenge" ? " (verification challenge)" : ""}`);
    if ([403, 429, 503].includes(status)) this.retryAt = retryAfter(headers["retry-after"], new Date());
  }
}

export function announcedTotal(heading: string): number | undefined {
  const count = /^(\d[\d.,]*)\s/.exec(heading)?.[1];
  if (count !== undefined) return Number(count.replace(/[.,]/g, ""));
  if (/^(?:no (?:hem trobat|s['’]han trobat|hi ha) (?:cap )?(?:resultats?|immobles?|habitatges?|anuncis?)|no (?:hemos encontrado|se han encontrado|hay) (?:ningún )?(?:resultados?|inmuebles?|viviendas?|anuncios?))(?:\s|[.!]|$)/i.test(heading)) {
    return 0;
  }
}

export function normalizeSearch(input: string): { provider: ProviderId; url: string } {
  const url = trustedUrl(input.trim(), Object.values(providers).map(({ host }) => host));
  const provider = (Object.keys(providers) as ProviderId[]).find((key) => providers[key].host === url.hostname)!;
  const path = basePath(url.pathname);
  if (!providers[provider].search.test(path) || providers[provider].page.test(path) ||
      [...url.searchParams].some(([key, value]) => pageParams.has(key.toLowerCase()) && value !== "1")) {
    throw new Error("Unsupported search path");
  }
  url.pathname = provider === "idealista" ? `${path}/` : path;
  url.hash = "";
  url.searchParams.sort();
  return { provider, url: url.href };
}

function isPageOf(url: URL, original: URL, provider: Provider): boolean {
  if (url.origin !== original.origin || url.username || url.password) return false;
  for (const key of new Set(original.searchParams.keys())) {
    if (!pageParams.has(key.toLowerCase()) &&
        JSON.stringify(url.searchParams.getAll(key)) !== JSON.stringify(original.searchParams.getAll(key))) return false;
  }
  const path = basePath(url.pathname);
  return path === basePath(original.pathname) ||
    (provider.page.test(path) && path.replace(provider.page, "") === basePath(original.pathname));
}

function preserveFilters(url: URL, original: URL): void {
  for (const key of new Set(original.searchParams.keys())) {
    if (pageParams.has(key.toLowerCase())) continue;
    const expected = original.searchParams.getAll(key);
    const received = url.searchParams.getAll(key);
    if (!received.length) for (const value of expected) url.searchParams.append(key, value);
    else if (JSON.stringify(expected) !== JSON.stringify(received)) throw new Error("Pagination changed search filters");
  }
  url.hash = "";
  url.searchParams.sort();
}

async function browserPage<T>(
  id: ProviderId, options: BrowserOptions, allowed: (url: URL) => boolean, use: (page: Page) => Promise<T>,
): Promise<T> {
  const provider = providers[id];
  const address = await publicAddress(provider.host);
  const ip = address.includes(":") ? `[${address}]` : address;
  const mediaHost = id === "yaencontre" && options.capture?.limit ? "media.yaencontre.com" : undefined;
  const mediaAddress = mediaHost && await publicAddress(mediaHost);
  const mediaRule = mediaAddress ? `MAP ${mediaHost} ${mediaAddress.includes(":") ? `[${mediaAddress}]` : mediaAddress}, ` : "";
  const userDataDir = join(options.storage, "browser", id);
  await mkdir(userDataDir, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: options.executable,
    userDataDir,
    headless: false,
    timeout: 25_000,
    args: ["--no-proxy-server", `--host-resolver-rules=MAP ${provider.host} ${ip}, ${mediaRule}MAP * ~NOTFOUND`],
  });
  try {
    const page = await browser.newPage();
    if (mediaHost) await page.setCacheEnabled(false);
    await page.setRequestInterception(true);
    const images = new Set<string>();
    const captures = new Set<Promise<void>>();
    if (mediaHost && options.capture) {
      const capture = options.capture;
      page.on("response", (response) => {
        const contentType = response.headers()["content-type"] ?? "";
        const length = Number(response.headers()["content-length"]);
        if (!images.has(response.url()) || !response.ok() || !/^image\/(?:webp|jpeg|png)\b/i.test(contentType) ||
            length > 2 * 1024 * 1024) return;
        const pending = response.buffer().then((bytes) => {
          if (bytes.length <= 2 * 1024 * 1024) return capture.image(response.url(), bytes);
        }).catch(() => undefined).finally(() => captures.delete(pending));
        captures.add(pending);
      });
    }
    page.on("request", (request) => {
      const url = new URL(request.url());
      const sameOrigin = url.origin === `https://${provider.host}` && !url.username && !url.password;
      const type = request.resourceType();
      const publicPhoto = mediaHost && url.origin === `https://${mediaHost}` && !url.username && !url.password &&
        type === "image" && /^\/img\/photo\/w(?:\d{2,3}|10[012]\d)\//.test(url.pathname) &&
        (images.has(url.href) || images.size < (options.capture?.limit ?? 0));
      if (publicPhoto) images.add(url.href);
      const permitted = publicPhoto || (sameOrigin && (request.isNavigationRequest() ? allowed(url) :
        !["image", "media", "font"].includes(type)));
      void (permitted ? request.continue() : request.abort()).catch(() => undefined);
    });
    const result = await use(page);
    if (mediaHost) {
      await page.waitForNetworkIdle({ idleTime: 250, timeout: 3500 }).catch(() => undefined);
      await Promise.allSettled([...captures]);
    }
    return result;
  } finally {
    await browser.close();
  }
}

async function open(page: Page, url: URL): Promise<void> {
  const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 25_000 });
  if (!response) throw new Error("Portal did not return a response");
  if (!response.ok()) throw new PortalHttpError(response);
}

async function materializeLazyCards(page: Page, selector: string): Promise<void> {
  const { bottom, step } = await page.evaluate((link) => {
    const anchors = document.querySelectorAll(link);
    const last = anchors[anchors.length - 1]?.closest("article");
    return { bottom: last ? window.scrollY + last.getBoundingClientRect().top : 0, step: Math.max(400, window.innerHeight - 140) };
  }, selector);
  for (let y = step, i = 0; y <= bottom + step && i < 45; y += step, i++) {
    await page.evaluate((offset) => window.scrollTo(0, offset), y);
    await new Promise((resolve) => setTimeout(resolve, 140));
  }
}

export async function fetchListings(input: string, options: BrowserOptions): Promise<Result> {
  const { provider: id, url } = normalizeSearch(input);
  const portal = providers[id];
  const original = new URL(url);
  const records = new Map<string, Listing>();
  const visited = new Set<string>();
  try {
    return await browserPage(id, options, (target) => isPageOf(target, original, portal), async (page) => {
      let target: URL | undefined = original;
      let declared: number | undefined;
      while (target) {
        if (!isPageOf(target, original, portal) || visited.has(target.href) || visited.size >= maxPages) {
          throw new Error("Unexpected pagination or page limit reached");
        }
        visited.add(target.href);
        await open(page, target);
        if (id === "yaencontre") await materializeLazyCards(page, portal.link);
        const data = await page.evaluate(({ link, price, next, responsiveImages }) => {
          const heading = document.querySelector("h1")?.textContent?.trim() ?? "";
          const cards = [...document.querySelectorAll<HTMLAnchorElement>(link)].map((a) => {
            const article = a.closest("article")!;
            const text = article.innerText.slice(0, 900);
            return {
              href: a.href, title: a.textContent?.trim() || a.title.trim(),
              price: article.querySelector(price)?.textContent?.trim(),
              area: /(?:^|\s)(\d+(?:[.,]\d+)?)\s*m[²2](?:\s|$)/i.exec(text)?.[1],
              rooms: /(?:^|\s)(\d+)\s*(?:hab\.|habitacions|habitaciones)/i.exec(text)?.[1],
              photos: [...article.querySelectorAll<HTMLImageElement>("img")]
                .map((img) => {
                  const source = responsiveImages && img.closest("picture")
                    ?.querySelector("source[srcset]")?.getAttribute("srcset")?.split(",")[0]?.trim().split(/\s+/)[0];
                  return source || img.getAttribute("data-src") || img.getAttribute("src") || "";
                })
                .filter(Boolean).slice(0, 16),
            };
          });
          return {
            cards, heading,
            next: document.querySelector<HTMLLinkElement | HTMLAnchorElement>(next)?.href,
          };
        }, { link: portal.link, price: portal.price, next: portal.next, responsiveImages: id === "yaencontre" });
        if (visited.size === 1) declared = announcedTotal(data.heading);
        const locality = id === "fotocasa" ? original.pathname.split("/")[4] : undefined;
        let accepted = 0;
        for (const card of data.cards) {
          const detail = new URL(card.href);
          const match = portal.detail.exec(detail.pathname);
          if (detail.origin !== original.origin || !match || !card.title ||
              (locality && match[1] !== locality)) continue;
          const externalId = id === "fotocasa" ? match[2] : match[1];
          accepted++;
          records.set(externalId, {
            provider: id, externalId, url: detail.origin + detail.pathname, title: card.title.slice(0, 260),
            price: card.price?.includes("€") ? positiveInt(card.price) : undefined,
            area: card.area ? Number(card.area.replace(",", ".")) : undefined,
            rooms: positiveInt(card.rooms),
            location: locality ?? (id === "habitaclia" ? detail.pathname.split("/")[3] : undefined),
            operation: /(?:alquiler|llogar|lloguer)/.test(basePath(original.pathname)) ? "rent" : "sale",
            photoUrls: allowedPhotos(id, card.photos),
          });
        }
        if (!accepted && !(declared === 0 && !data.next)) throw new Error("No recognized listings or explicit empty result");
        target = data.next ? new URL(data.next) : undefined;
        if (target) preserveFilters(target, original);
      }
      if (declared === undefined || declared !== records.size) throw new Error("Listing count does not match the portal total");
      return { complete: true, listings: [...records.values()], pages: visited.size };
    });
  } catch (error) {
    if (error instanceof PortalHttpError) {
      return { complete: false, listings: [], reason: error.message, retryAt: error.retryAt, pages: visited.size };
    }
    const message = error instanceof Error ? error.message : "";
    const reason = /^(Portal returned HTTP \d+|Unexpected pagination or page limit reached|Pagination changed search filters|No recognized listings or explicit empty result|Listing count does not match the portal total)$/.test(message)
      ? message : "Portal navigation failed or timed out";
    return { complete: false, listings: [], reason, pages: visited.size };
  }
}

export function allowedPhotos(provider: ProviderId, urls: string[]): string[] {
  const result = new Map<string, string>();
  for (const value of urls) {
    try {
      const url = trustedUrl(value, providers[provider].imageHosts);
      if (url.hostname === "static.fotocasa.es" && !url.pathname.startsWith("/images/ads/")) continue;
      if (url.hostname === "media.yaencontre.com" && !url.pathname.startsWith("/img/photo/")) continue;
      if (/\b(?:logo|avatar|agency|agencia|placeholder|banner|no-image|sprite)\b/i.test(url.pathname)) continue;
      const key = photoAddressKey(url.href);
      if (!result.has(key)) result.set(key, url.href);
    } catch { /* Images on unrelated hosts are outside this connector. */ }
  }
  return [...result.values()].slice(0, 8);
}

export function photoAddressKey(input: string): string {
  const url = new URL(input);
  const path = url.hostname === "media.yaencontre.com"
    ? url.pathname.replace(/\/w\d+\//, "/").replace(/\.(?:jpe?g|png)(?:\.webp)?$|\.webp$/i, "")
    : url.pathname.replace(/\.(?:webp|jpe?g|png|avif)$/i, "");
  return url.origin + path;
}

export async function fetchGalleries(
  id: ProviderId, details: string[], options: BrowserOptions,
): Promise<Map<string, string[]>> {
  const portal = providers[id];
  const targets = new Set(details.map((url) => new URL(url).pathname));
  return browserPage(id, options, (url) => targets.has(url.pathname) && portal.detail.test(url.pathname),
    async (page) => {
      const result = new Map<string, string[]>();
      for (const detail of details) {
        try {
          await open(page, new URL(detail));
          const raw = await page.evaluate(({ hosts, responsiveImages }) => {
            const known = (value: string) => {
              try { return hosts.includes(new URL(value).hostname); } catch { return false; }
            };
            const urls = [...document.querySelectorAll<HTMLImageElement>("main img, article img, [class*=gallery] img, [class*=Gallery] img")]
              .filter((img) => {
                const other = img.closest("article")?.querySelector<HTMLAnchorElement>("h2 a[href], h3 a[href], a.item-link[href]");
                return !other || other.pathname === location.pathname;
              })
              .map((img) => {
                const source = responsiveImages && img.closest("picture")
                  ?.querySelector("source[srcset]")?.getAttribute("srcset")?.split(",")[0]?.trim().split(/\s+/)[0];
                return source || img.getAttribute("data-src") || img.getAttribute("src") || "";
              }).filter(known);
            for (const element of document.querySelectorAll<HTMLScriptElement>("script[type='application/ld+json']")) {
              try {
                const root: unknown = JSON.parse(element.textContent ?? "");
                const visit = (value: unknown) => {
                  if (Array.isArray(value)) value.forEach(visit);
                  else if (value && typeof value === "object") {
                    for (const [key, child] of Object.entries(value)) {
                      if (key === "image" || key === "photo") {
                        for (const item of Array.isArray(child) ? child : [child]) {
                          const url = typeof item === "string" ? item : item?.contentUrl ?? item?.url;
                          if (typeof url === "string" && known(url)) urls.push(url);
                        }
                      } else if (typeof child === "object") visit(child);
                    }
                  }
                };
                visit(root);
              } catch { /* A detail page can omit structured images. */ }
            }
            return urls;
          }, { hosts: portal.imageHosts, responsiveImages: id === "yaencontre" });
          result.set(detail, allowedPhotos(id, raw));
        } catch { break; }
      }
      return result;
    });
}
