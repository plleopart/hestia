import { Bot, GrammyError, InlineKeyboard, type Context } from "grammy";
import type { PrismaClient } from "@prisma/client";
import pino from "pino";
import { ca, formatDate, nameOf, reasonText, renderEvent, statusText, summarize } from "./locales/ca";
import { type EventPayload, Monitor } from "./monitor";
import { normalizeSearch } from "./providers";

type Settings = { token: string; chatIds: string[]; zone: string };
type SourceInput = ReturnType<typeof normalizeSearch> & { originalUrl: string };
type Draft =
  | { kind: "name"; sources: SourceInput[] }
  | { kind: "urls"; name: string; sources: SourceInput[] }
  | { kind: "source"; searchId: number }
  | { kind: "time" };
const size = 6;
const home = () => new InlineKeyboard().text(ca.home, "home");
const cancel = () => new InlineKeyboard().text(ca.cancel, "cancel");
const draftKey = (ctx: Context) => `${ctx.chat?.id}:${ctx.from?.id}`;
const state = (enabled: boolean, initializedAt?: Date | null) => enabled
  ? initializedAt === null ? ca.pending : ca.active : ca.paused;
const sourceInput = (text: string): SourceInput => ({ ...normalizeSearch(text), originalUrl: text.trim() });

function eventKeyboard(payload: EventPayload): InlineKeyboard | undefined {
  if (!payload.links?.length) return;
  const keyboard = new InlineKeyboard();
  for (const link of payload.links.slice(0, 8)) keyboard.url(`🔗 ${nameOf(link.provider)}`, link.url).row();
  return keyboard;
}

export function telegram(db: PrismaClient, monitor: Monitor, settings: Settings, logger: pino.Logger) {
  const bot = new Bot(settings.token);
  const allowed = new Set(settings.chatIds);
  const drafts = new Map<string, Draft>();
  const reply = (ctx: Context, text: string, keyboard?: InlineKeyboard) =>
    ctx.reply(text.slice(0, 3900), { reply_markup: keyboard, link_preview_options: { is_disabled: true } });
  const liveSearch = (id: number) => db.search.findFirst({ where: { id, archivedAt: null } });

  bot.use(async (ctx, next) => {
    if (ctx.chat && allowed.has(String(ctx.chat.id))) await next();
  });

  async function mainMenu(ctx: Context) {
    const [searches, settingsRow, count, last] = await Promise.all([
      db.search.count({ where: { archivedAt: null, enabled: true } }),
      db.settings.findUniqueOrThrow({ where: { id: 1 } }),
      db.property.count({ where: { mergedIntoId: null, listings: { some: { observations: { some: {
        misses: { lt: 2 }, source: { enabled: true, archivedAt: null, search: { enabled: true, archivedAt: null } },
      } } } } } }),
      db.run.findFirst({ where: { finishedAt: { not: null } }, orderBy: { id: "desc" } }),
    ]);
    await reply(ctx, [
      ca.title, `${ca.labels.searches}: ${searches}`, `${ca.labels.properties}: ${count}`,
      `${ca.labels.time}: ${settingsRow.time} · ${state(settingsRow.enabled)}`,
      `${ca.labels.latest}: ${last?.finishedAt ? formatDate(last.finishedAt, settings.zone) : ca.unknownResult}`,
    ].join("\n"), new InlineKeyboard().text(ca.searches, "ls:0").text(ca.add, "add").row()
      .text(ca.schedule, "schedule").text(ca.run, "run:0").row().text(ca.recent, "new:0").text(ca.status, "status"));
  }

  async function list(ctx: Context, offset = 0, archived = false) {
    const searches = await db.search.findMany({
      where: { archivedAt: archived ? { not: null } : null },
      orderBy: { id: "asc" }, skip: offset, take: size + 1,
      include: { sources: { where: { archivedAt: null } } },
    });
    const keyboard = new InlineKeyboard();
    for (const search of searches.slice(0, size)) {
      keyboard.text(`${search.name} · ${search.sources.length} ${ca.labels.sources.toLowerCase()}`,
        archived ? `restore:${search.id}` : `search:${search.id}`).row();
    }
    if (offset > 0) keyboard.text(ca.older, `${archived ? "arch" : "ls"}:${Math.max(0, offset - size)}`);
    if (searches.length > size) keyboard.text(ca.newer, `${archived ? "arch" : "ls"}:${offset + size}`);
    keyboard.row();
    if (!archived) keyboard.text(ca.add, "add").text(ca.archive, "arch:0").row();
    keyboard.text(archived ? ca.back : ca.home, archived ? "ls:0" : "home");
    await reply(ctx, searches.length ? archived ? ca.archive : ca.searches : ca.noSearches, keyboard);
  }

  async function showSearch(ctx: Context, id: number, offset = 0) {
    const search = await liveSearch(id);
    if (!search) { await reply(ctx, ca.missingSearch, home()); return; }
    const all = await db.searchSource.findMany({
      where: { searchId: id }, orderBy: [{ archivedAt: "asc" }, { id: "asc" }],
      include: { executions: { take: 1, orderBy: { id: "desc" } } },
    });
    const current = new Set((await db.sourceListing.findMany({
      where: { misses: { lt: 2 }, source: { searchId: id, enabled: true, archivedAt: null } },
      select: { listing: { select: { propertyId: true } } },
    })).map(({ listing }) => listing.propertyId));
    const visible = all.slice(offset, offset + size);
    const available = all.filter((source) => source.enabled && !source.archivedAt);
    const keyboard = new InlineKeyboard();
    for (const source of visible) keyboard.text(
      `${nameOf(source.provider)} · ${source.archivedAt ? ca.archive : state(source.enabled, source.initializedAt)}`, `source:${source.id}`,
    ).row();
    if (offset) keyboard.text(ca.older, `srcpage:${id}:${Math.max(0, offset - size)}`);
    if (all.length > offset + size) keyboard.text(ca.newer, `srcpage:${id}:${offset + size}`);
    await reply(ctx, [
      search.name, state(search.enabled),
      `${ca.labels.properties}: ${current.size}`,
      available.length ? `${ca.labels.sources}: ${available.length} · ${ca.pending}: ${available.filter((s) => !s.initializedAt).length}` : ca.noSources,
      ...visible.map((s) => `${nameOf(s.provider)} · ${statusText(s.executions[0]?.status)}`),
    ].join("\n"), keyboard.row().text(ca.addSource, `addsrc:${id}`).text(ca.run, `run:${id}`).row()
      .text(search.enabled ? ca.pause : ca.resume, `tog:${id}`).text(ca.remove, `remove:${id}`).row().text(ca.back, "ls:0"));
  }

  async function showSource(ctx: Context, id: number) {
    const source = await db.searchSource.findFirst({
      where: { id, search: { archivedAt: null } }, include: { search: true, executions: { orderBy: { id: "desc" }, take: 1 } },
    });
    if (!source) { await reply(ctx, ca.missingSource, home()); return; }
    const lastComplete = await db.sourceExecution.findFirst({
      where: { sourceId: id, status: "complete" }, orderBy: { id: "desc" },
    });
    const last = source.executions[0];
    const keyboard = new InlineKeyboard().url(`🔗 ${nameOf(source.provider)}`, source.url).row();
    if (source.archivedAt) keyboard.text(ca.restore, `togsrc:${id}`);
    else keyboard.text(source.enabled ? ca.pause : ca.resume, `togsrc:${id}`).text(ca.remove, `remsrc:${id}`);
    await reply(ctx, [
      source.search.name, nameOf(source.provider), source.archivedAt ? ca.archive : state(source.enabled, source.initializedAt),
      `${ca.labels.latest}: ${statusText(last?.status)}${last?.reason ? ` · ${reasonText(last.reason)}` : ""}`,
      ...(last?.retryAt && last.retryAt > new Date() ? [`${ca.labels.nextAllowed}: ${formatDate(last.retryAt, settings.zone)}`] : []),
      `${ca.labels.lastSeen}: ${lastComplete?.finishedAt ? formatDate(lastComplete.finishedAt, settings.zone) : ca.unknownResult}`,
      `${ca.labels.result}: ${lastComplete?.count ?? ca.unknownResult}`,
    ].join("\n"), keyboard.row().text(ca.back, `search:${source.searchId}`));
  }

  async function begin(ctx: Context, initial?: string) {
    if (initial) {
      try { drafts.set(draftKey(ctx), { kind: "name", sources: [sourceInput(initial)] }); }
      catch { await reply(ctx, ca.badUrl, home()); return; }
    } else drafts.set(draftKey(ctx), { kind: "name", sources: [] });
    await reply(ctx, ca.askName, cancel());
  }

  async function showDraft(ctx: Context, draft: Extract<Draft, { kind: "urls" }>) {
    const keyboard = new InlineKeyboard().text(ca.cancel, "cancel");
    if (draft.sources.length) keyboard.row().text(ca.addAnother, "moreurl").text(ca.saveSearch, "savesearch");
    await reply(ctx, [draft.name, ...draft.sources.map((s) => `• ${nameOf(s.provider)} · ${s.url}`),
      ca.askUrl].join("\n"), keyboard);
  }

  async function schedule(ctx: Context) {
    const row = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
    await reply(ctx, [
      ca.schedule, `${ca.labels.time}: ${row.time}`, `${ca.labels.zone}: ${settings.zone}`, state(row.enabled),
    ].join("\n"), new InlineKeyboard().text(ca.changeTime, "time").text(row.enabled ? ca.pause : ca.resume, "togguide").row()
      .text(ca.run, "run:0").text(ca.home, "home"));
  }

  async function launch(ctx: Context, id?: number) {
    if (id && !await liveSearch(id)) { await reply(ctx, ca.missingSearch, home()); return; }
    if (monitor.busy) { await reply(ctx, ca.busy, home()); return; }
    const pending = monitor.run({ searchId: id, requestingChat: String(ctx.chat!.id) });
    void pending.then((summary) => reply(ctx, summary ? summarize(summary) : ca.busy, home()))
      .catch(async () => {
        logger.error("Manual execution failed");
        await reply(ctx, ca.genericError, home()).catch(() => undefined);
      });
    await reply(ctx, ca.started);
  }

  async function serviceStatus(ctx: Context) {
    const [runs, sources] = await Promise.all([
      db.run.findMany({ take: 5, orderBy: { id: "desc" } }),
      db.searchSource.findMany({ where: { archivedAt: null, enabled: true, search: { archivedAt: null, enabled: true } }, take: 20,
        include: { search: true, executions: { take: 1, orderBy: { id: "desc" } } } }),
    ]);
    await reply(ctx, [
      ca.status, ca.labels.recentRuns, ...(runs.length ? runs.map((r) => `• ${formatDate(r.startedAt, settings.zone)} · ${statusText(r.status)}`) : [ca.emptyRuns]),
      ca.labels.statuses, ...sources.map((s) => `• ${s.search.name} · ${nameOf(s.provider)} · ${statusText(s.executions[0]?.status)}${s.executions[0]?.reason ? ` · ${reasonText(s.executions[0].reason)}` : ""}`),
    ].join("\n"), home());
  }

  async function recent(ctx: Context, offset = 0) {
    const events = await db.propertyEvent.findMany({
      where: { kind: "new", property: { mergedIntoId: null } }, orderBy: { id: "desc" }, skip: offset, take: size + 1,
    });
    const keyboard = new InlineKeyboard();
    for (const event of events.slice(0, size)) keyboard.text((event.payload as EventPayload).title?.slice(0, 60) ?? ca.recent, `event:${event.id}`).row();
    if (offset) keyboard.text(ca.older, `new:${Math.max(0, offset - size)}`);
    if (events.length > size) keyboard.text(ca.newer, `new:${offset + size}`);
    await reply(ctx, events.length ? ca.recent : ca.emptyEvents, keyboard.row().text(ca.home, "home"));
  }

  bot.command("start", mainMenu);
  bot.command("help", (ctx) => reply(ctx, Object.entries(ca.commands).map(([command, text]) => `/${command} · ${text}`).join("\n"), home()));
  bot.command("add", (ctx) => begin(ctx, ctx.match.trim() || undefined));
  bot.command("list", (ctx) => list(ctx));
  bot.command("remove", async (ctx) => {
    const id = Number(ctx.match);
    if (id > 0 && await liveSearch(id)) await reply(ctx, ca.confirmSearch, new InlineKeyboard().text(ca.yesRemove, `archive:${id}`).text(ca.cancel, `search:${id}`));
    else await list(ctx);
  });
  bot.command("schedule", schedule);
  bot.command("run", (ctx) => launch(ctx));
  bot.command("status", serviceStatus);
  bot.command(["pause", "resume"], async (ctx) => {
    const enabled = ctx.message?.text.split(/\s/)[0].split("@")[0] === "/resume";
    await db.settings.update({ where: { id: 1 }, data: { enabled } });
    await reply(ctx, enabled ? ca.scheduleResumed : ca.schedulePaused, home());
  });
  bot.command("new", (ctx) => recent(ctx));
  bot.command("cancel", async (ctx) => { drafts.delete(draftKey(ctx)); await reply(ctx, ca.cancelled, home()); });

  bot.on("callback_query:data", async (ctx) => {
    await ctx.answerCallbackQuery();
    const [action, rawId, rawOffset] = ctx.callbackQuery.data.split(":");
    const id = Number(rawId) || 0;
    switch (action) {
      case "home": return mainMenu(ctx);
      case "ls": return list(ctx, id);
      case "arch": return list(ctx, id, true);
      case "search": return showSearch(ctx, id);
      case "srcpage": return showSearch(ctx, id, Number(rawOffset) || 0);
      case "source": return showSource(ctx, id);
      case "add": return begin(ctx);
      case "schedule": return schedule(ctx);
      case "run": return launch(ctx, id || undefined);
      case "status": return serviceStatus(ctx);
      case "new": return recent(ctx, id);
      case "event": {
        const event = await db.propertyEvent.findUnique({ where: { id } });
        if (event) {
          const payload = event.payload as EventPayload;
          return reply(ctx, renderEvent(event.kind, payload), (eventKeyboard(payload) ?? new InlineKeyboard()).row().text(ca.back, "new:0"));
        }
        return recent(ctx);
      }
      case "cancel":
        drafts.delete(draftKey(ctx));
        return reply(ctx, ca.cancelled, home());
      case "moreurl": return reply(ctx, ca.askUrl, cancel());
      case "time":
        drafts.set(draftKey(ctx), { kind: "time" });
        return reply(ctx, ca.askTime, cancel());
      case "togguide": {
        const row = await db.settings.findUniqueOrThrow({ where: { id: 1 } });
        await db.settings.update({ where: { id: 1 }, data: { enabled: !row.enabled } });
        return schedule(ctx);
      }
      case "savesearch": {
        const draft = drafts.get(draftKey(ctx));
        if (draft?.kind !== "urls" || !draft.sources.length) return reply(ctx, ca.missingDraft, home());
        const search = await db.search.create({ data: { name: draft.name, sources: { create: draft.sources } } });
        drafts.delete(draftKey(ctx));
        await reply(ctx, ca.saved);
        return showSearch(ctx, search.id);
      }
      case "addsrc":
        if (!await liveSearch(id)) return reply(ctx, ca.missingSearch, home());
        drafts.set(draftKey(ctx), { kind: "source", searchId: id });
        return reply(ctx, ca.askUrl, cancel());
      case "tog": {
        const search = await liveSearch(id);
        if (!search) return reply(ctx, ca.missingSearch, home());
        await db.$transaction([
          db.search.update({ where: { id }, data: { enabled: !search.enabled } }),
          db.sourceListing.updateMany({ where: { source: { searchId: id }, misses: 1 }, data: { misses: 0 } }),
        ]);
        return showSearch(ctx, id);
      }
      case "togsrc": {
        const source = await db.searchSource.findFirst({ where: { id, search: { archivedAt: null } } });
        if (!source) return reply(ctx, ca.missingSource, home());
        await db.$transaction([
          db.searchSource.update({ where: { id }, data: { enabled: source.archivedAt ? true : !source.enabled, archivedAt: null } }),
          db.sourceListing.updateMany({ where: { sourceId: id, misses: 1 }, data: { misses: 0 } }),
        ]);
        return showSource(ctx, id);
      }
      case "remove": return reply(ctx, ca.confirmSearch, new InlineKeyboard().text(ca.yesRemove, `archive:${id}`).text(ca.cancel, `search:${id}`));
      case "remsrc": return reply(ctx, ca.confirmSource, new InlineKeyboard().text(ca.yesRemove, `archsrc:${id}`).text(ca.cancel, `source:${id}`));
      case "archive":
        await db.$transaction([
          db.search.updateMany({ where: { id, archivedAt: null }, data: { archivedAt: new Date(), enabled: false } }),
          db.sourceListing.updateMany({ where: { source: { searchId: id }, misses: 1 }, data: { misses: 0 } }),
        ]);
        return reply(ctx, ca.removed, home());
      case "archsrc": {
        const source = await db.searchSource.findFirst({ where: { id, archivedAt: null, search: { archivedAt: null } } });
        if (!source) return reply(ctx, ca.missingSource, home());
        await db.$transaction([
          db.searchSource.update({ where: { id }, data: { archivedAt: new Date(), enabled: false } }),
          db.sourceListing.updateMany({ where: { sourceId: id, misses: 1 }, data: { misses: 0 } }),
        ]);
        await reply(ctx, ca.removed);
        return showSearch(ctx, source.searchId);
      }
      case "restore":
        await db.search.updateMany({ where: { id, archivedAt: { not: null } }, data: { archivedAt: null, enabled: true } });
        return showSearch(ctx, id);
      default: return mainMenu(ctx);
    }
  });

  bot.on("message:text", async (ctx, next) => {
    const key = draftKey(ctx);
    const draft = drafts.get(key);
    const text = ctx.message.text.trim();
    if (!draft || text.startsWith("/")) return next();
    if (draft.kind === "name") {
      if (!text || text.length > 60 || /[\r\n]/.test(text)) return reply(ctx, ca.invalidName, cancel());
      const updated = { kind: "urls", name: text, sources: draft.sources } as const;
      drafts.set(key, updated);
      return showDraft(ctx, updated);
    }
    if (draft.kind === "time") {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(text)) return reply(ctx, ca.badTime, cancel());
      await db.settings.update({ where: { id: 1 }, data: { time: text } });
      drafts.delete(key);
      await reply(ctx, ca.timeSaved);
      return schedule(ctx);
    }
    let input: SourceInput;
    try { input = sourceInput(text); }
    catch { return reply(ctx, ca.badUrl, cancel()); }
    if (draft.kind === "urls") {
      if (draft.sources.some((source) => source.url === input.url)) return reply(ctx, ca.duplicateUrl, cancel());
      draft.sources.push(input);
      return showDraft(ctx, draft);
    }
    const search = await liveSearch(draft.searchId);
    if (!search) { drafts.delete(key); return reply(ctx, ca.missingSearch, home()); }
    const existing = await db.searchSource.findUnique({ where: { searchId_url: { searchId: search.id, url: input.url } } });
    if (existing && !existing.archivedAt) return reply(ctx, ca.duplicateUrl, cancel());
    if (existing) await db.searchSource.update({ where: { id: existing.id }, data: { archivedAt: null, enabled: true } });
    else await db.searchSource.create({ data: { searchId: search.id, ...input } });
    drafts.delete(key);
    await reply(ctx, ca.sourceAdded);
    return showSearch(ctx, search.id);
  });

  bot.catch(({ error }) => logger.warn({ kind: error instanceof Error ? error.name : "Unknown" }, "Telegram update failed"));

  let delivering = false;
  async function deliver() {
    if (delivering) return;
    delivering = true;
    try {
      const rows = await db.notification.findMany({
        where: { state: "pending", nextAttempt: { lte: new Date() } },
        orderBy: [{ eventId: "asc" }, { id: "asc" }], take: 15, include: { event: true },
      });
      for (const row of rows) {
        if (!allowed.has(row.chatId)) {
          await db.notification.update({ where: { id: row.id }, data: { state: "cancelled" } });
          continue;
        }
        const attempts = row.attempts + 1;
        const payload = row.event.payload as EventPayload;
        try {
          const message = await bot.api.sendMessage(row.chatId, renderEvent(row.event.kind, payload).slice(0, 3900),
            { reply_markup: eventKeyboard(payload), link_preview_options: { is_disabled: true } });
          await db.notification.update({
            where: { id: row.id }, data: { state: "sent", sentAt: new Date(), messageId: message.message_id, attempts },
          });
        } catch (error) {
          const delay = error instanceof GrammyError ? error.parameters.retry_after : undefined;
          const permanent = error instanceof GrammyError && (error.error_code === 400 || error.error_code === 403);
          await db.notification.update({
            where: { id: row.id }, data: {
              attempts, state: permanent || attempts >= 6 ? "failed" : "pending",
              nextAttempt: new Date(Date.now() + Math.max(delay ?? 0, 2 ** attempts * 15) * 1000),
            },
          });
          if (delay) break;
        }
      }
    } finally { delivering = false; }
  }

  return { bot, deliver };
}
