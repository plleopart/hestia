import { mkdir } from "node:fs/promises";
import { PrismaClient } from "@prisma/client";
import cron from "node-cron";
import pino from "pino";
import { config, localClock } from "./config";
import { ca } from "./locales/ca";
import { Monitor, recoverRuns } from "./monitor";
import { telegram } from "./telegram";

async function main() {
  const env = config();
  const log = pino({ level: env.LOG_LEVEL, redact: ["token", "*.token", "authorization"] });
  const db = new PrismaClient();
  let stopping = false;
  await mkdir(env.HESTIA_DATA_DIR, { recursive: true });
  await db.settings.upsert({ where: { id: 1 }, create: { id: 1 }, update: {} });
  await recoverRuns(db);
  const monitor = new Monitor(db, { executable: env.HESTIA_CHROME_EXECUTABLE, storage: env.HESTIA_DATA_DIR },
    env.TELEGRAM_ALLOWED_CHAT_IDS, env.HESTIA_PHOTO_REQUESTS_PER_RUN, env.HESTIA_DETAIL_PAGES_PER_PROVIDER,
    env.HESTIA_MATCH_PROVIDER_PAIRS);
  const { bot, deliver } = telegram(db, monitor, {
    token: env.TELEGRAM_BOT_TOKEN, chatIds: env.TELEGRAM_ALLOWED_CHAT_IDS, zone: env.TZ,
  }, log);

  async function checkSchedule() {
    if (stopping || monitor.busy) return;
    const now = localClock(new Date(), env.TZ);
    const settings = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    if (!settings.enabled || now.time < settings.time || settings.lastScheduledDate === now.date) return;
    const result = await monitor.run({ scheduledDate: now.date });
    if (result) log.info({ runId: result.id, sources: result.sources, completed: result.completedSources }, "Scheduled run finished");
  }

  let task: ReturnType<typeof cron.schedule> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let delivery: Promise<void> | undefined;
  const logTaskError = () => log.error("Background task failed");
  const flush = () => {
    if (stopping || delivery) return;
    delivery = deliver().catch(logTaskError).finally(() => { delivery = undefined; });
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    void task?.stop();
    clearInterval(timer);
    if (bot.isRunning()) void bot.stop().catch(logTaskError);
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await bot.init();
    await bot.api.setMyCommands(Object.entries(ca.commands).map(([command, description]) => ({ command, description })),
      { language_code: "ca" });
    if (stopping) return;
    await bot.start({
      allowed_updates: ["message", "callback_query"],
      onStart: () => {
        log.info("Telegram polling started");
        task = cron.schedule("* * * * *", () => { void checkSchedule().catch(logTaskError); }, { timezone: env.TZ });
        timer = setInterval(flush, 4000);
        flush();
        void checkSchedule().catch(logTaskError);
      },
    });
  } finally {
    stop();
    await monitor.wait()?.catch(logTaskError);
    await delivery;
    await db.$disconnect();
  }
}

void main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : "";
  console.error(message.startsWith("Invalid environment variables:") ? message : "Hestia startup failed; check the database and Telegram configuration.");
  process.exitCode = 1;
});
