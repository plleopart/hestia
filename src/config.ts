import "dotenv/config";
import { z } from "zod";
import { providers } from "./providers";

const timezone = z.string().refine((value) => {
  try { new Intl.DateTimeFormat("en", { timeZone: value }); return true; }
  catch { return false; }
}, "Invalid time zone");

const environment = z.object({
  TELEGRAM_BOT_TOKEN: z.string().regex(/^\d+:[\w-]+$/),
  TELEGRAM_ALLOWED_CHAT_IDS: z.string()
    .transform((value) => [...new Set(value.split(",").map((id) => id.trim()))])
    .refine((ids) => ids.every((id) => /^-?[1-9]\d*$/.test(id)), "Expected signed decimal chat IDs"),
  DATABASE_URL: z.string().regex(/^file:.+$/),
  TZ: timezone.default("Europe/Madrid"),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  HESTIA_DATA_DIR: z.string().min(1).default("/data"),
  HESTIA_CHROME_EXECUTABLE: z.string().min(1).default("/usr/bin/chromium"),
  HESTIA_PHOTO_REQUESTS_PER_RUN: z.coerce.number().int().min(0).max(1000).default(320),
  HESTIA_DETAIL_PAGES_PER_PROVIDER: z.coerce.number().int().min(0).max(25).default(8),
  HESTIA_MATCH_PROVIDER_PAIRS: z.string().default("")
    .transform((value) => value.split(",").map((pair) => pair.trim()).filter(Boolean))
    .refine((pairs) => pairs.every((pair) => {
      const ids = pair.split(":");
      return ids.length === 2 && ids[0] !== ids[1] && ids.every((id) => Object.hasOwn(providers, id));
    }), "Expected comma-separated pairs of supported providers")
    .transform((pairs) => new Set(pairs.map((pair) => pair.split(":").sort().join(":")))),
});

export function config() {
  const parsed = environment.safeParse(process.env);
  if (!parsed.success) throw new Error(`Invalid environment variables: ${parsed.error.issues.map(({ path }) => path.join(".")).join(", ")}`);
  return parsed.data;
}

export function localClock(now: Date, zone: string): { date: string; time: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  }).formatToParts(now);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return { date: `${fields.year}-${fields.month}-${fields.day}`, time: `${fields.hour}:${fields.minute}` };
}
