import type { PrismaClient } from "@prisma/client";
import pino from "pino";
import { expect, test, vi } from "vitest";
import { renderDashboard } from "../src/locales/ca";
import type { Monitor } from "../src/monitor";
import { telegram } from "../src/telegram";
import { renderScreen } from "../src/telegram-screen";

const user = { id: 8, is_bot: false as const, first_name: "Test" };
const chat = { id: -10012345, type: "supergroup" as const, title: "Test forum", is_forum: true as const };
const expectedCallbacks = [["ls:0", "add"], ["schedule", "run:0"], ["new:0", "status"]];

function dashboardBot(rejectRich = false) {
  const searchCount = vi.fn().mockResolvedValue(3);
  const notificationUpdate = vi.fn().mockResolvedValue({});
  const db = {
    search: {
      count: searchCount,
      findMany: vi.fn().mockResolvedValue([
        { id: 2, name: "Barcelona <Centre> & Gràcia", sources: [{ id: 5 }], enabled: true },
      ]),
    },
    property: { count: vi.fn().mockResolvedValue(187) },
    settings: { findUniqueOrThrow: vi.fn().mockResolvedValue({ time: "08:00", enabled: true }) },
    run: { findFirst: vi.fn().mockResolvedValue(null) },
    notification: {
      findMany: vi.fn().mockResolvedValue([{
        id: 3, chatId: String(chat.id), attempts: 0,
        event: { kind: "new", payload: {
          title: "Pis <Centre>", searches: ["Barcelona"], area: 65,
          links: [{ provider: "idealista", url: "https://www.idealista.com/inmueble/123456789/", price: 250000 }],
        } },
      }]),
      update: notificationUpdate,
    },
  } as unknown as PrismaClient;
  const { bot, deliver } = telegram(db, {} as Monitor, {
    token: "12345:test",
    chatIds: [String(chat.id)],
    zone: "Europe/Madrid",
  }, pino({ enabled: false }));
  bot.botInfo = {
    id: 12345, is_bot: true, username: "test_hestia_bot", first_name: "Hestia",
    can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false,
  };
  const requests: Array<{ method: string; payload: unknown }> = [];
  bot.api.config.use(async (_previous, method, payload) => {
    const methodName = String(method);
    requests.push({ method: methodName, payload });
    if (methodName === "sendRichMessage" && rejectRich) {
      return { ok: false, error_code: 404, description: "Not Found" };
    }
    return { ok: true, result: (methodName === "answerCallbackQuery" ? true : { message_id: 7 }) as never };
  });
  return { bot, requests, searchCount, deliver, notificationUpdate };
}

function keyboardCallbacks(payload: unknown): string[][] {
  const { reply_markup } = payload as { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } };
  return reply_markup.inline_keyboard.map((row) => row.map((button) => button.callback_data));
}

test("start sends a rich status table while keeping the main keyboard and the forum topic", async () => {
  const { bot, requests, searchCount } = dashboardBot();
  await bot.handleUpdate({
    update_id: 1,
    message: {
      message_id: 1, date: 1797168000, chat, from: user, text: "/start",
      is_topic_message: true, message_thread_id: 42,
      entities: [{ type: "bot_command", offset: 0, length: 6 }],
    },
  });
  expect(searchCount).toHaveBeenCalledWith({ where: { archivedAt: null } });
  expect(requests.map(({ method }) => method)).toEqual(["sendRichMessage"]);
  const { payload } = requests[0];
  expect(payload).toMatchObject({
    chat_id: chat.id, message_thread_id: 42,
    rich_message: { html: expect.stringContaining('<td align="right"><b>187</b></td>') },
  });
  expect(keyboardCallbacks(payload)).toEqual(expectedCallbacks);
});

test("the home button uses a formatted text fallback if the server rejects rich messages", async () => {
  const { bot, requests } = dashboardBot(true);
  await bot.handleUpdate({
    update_id: 2,
    callback_query: {
      id: "home", chat_instance: "test", from: user, data: "home",
      message: { message_id: 2, date: 1797168000, chat, text: "Menu", is_topic_message: true, message_thread_id: 42 },
    },
  });
  expect(requests.map(({ method }) => method)).toEqual(["answerCallbackQuery", "sendRichMessage", "sendMessage"]);
  const { payload } = requests[2];
  expect(payload).toMatchObject({
    chat_id: chat.id, message_thread_id: 42, parse_mode: "HTML",
    text: expect.stringContaining("Grups d’immobles · <b>187</b>"),
  });
  expect(keyboardCallbacks(payload)).toEqual(expectedCallbacks);
});

test("the dashboard formats the date and state using the configured time zone", () => {
  const dashboard = renderScreen(renderDashboard({
    enabled: false, searches: 3, properties: 187, time: "08:00", lastRun: new Date("2026-12-12T23:15:00Z"),
  }, "Europe/Madrid", new Date("2026-12-13T10:00:00Z")));
  expect(dashboard.rich).toContain("<b>🟡 En pausa</b>");
  expect(dashboard.rich).toContain("<b>Avui, 00:15</b>");
});

test("the list and schedule use the common screen layout and preserve their buttons", async () => {
  const { bot, requests } = dashboardBot();
  for (const [index, command] of ["/list", "/schedule"].entries()) {
    await bot.handleUpdate({
      update_id: index + 10,
      message: {
        message_id: index + 10, date: 1797168000, chat, from: user, text: command,
        entities: [{ type: "bot_command", offset: 0, length: command.length }],
      },
    });
  }
  expect(requests.map(({ method }) => method)).toEqual(["sendRichMessage", "sendRichMessage"]);
  expect(requests[0].payload).toMatchObject({
    rich_message: { html: expect.stringContaining("<td>Barcelona &lt;Centre&gt; &amp; Gràcia</td>") },
  });
  expect(keyboardCallbacks(requests[0].payload)).toEqual([["search:2"], ["add", "arch:0"], ["home"]]);
  expect(requests[1].payload).toMatchObject({
    rich_message: { html: expect.stringContaining('<td>Hora diària</td><td align="right"><b>08:00</b></td>') },
  });
  expect(keyboardCallbacks(requests[1].payload)).toEqual([["time", "togguide"], ["run:0", "home"]]);
});

test("outbox notifications retain their portal links and store the fallback message ID", async () => {
  const { deliver, requests, notificationUpdate } = dashboardBot(true);
  await deliver();
  expect(requests.map(({ method }) => method)).toEqual(["sendRichMessage", "sendMessage"]);
  expect(requests[0].payload).toMatchObject({
    rich_message: { html: expect.stringContaining("<p>Pis &lt;Centre&gt;</p>") },
  });
  expect(requests[1].payload).toMatchObject({
    text: expect.stringContaining("Superfície · <b>65 m²</b>"),
    reply_markup: { inline_keyboard: [[{ text: "🔗 Idealista", url: "https://www.idealista.com/inmueble/123456789/" }]] },
  });
  expect(notificationUpdate).toHaveBeenCalledWith({
    where: { id: 3 }, data: { state: "sent", sentAt: expect.any(Date), messageId: 7, attempts: 1 },
  });
});
