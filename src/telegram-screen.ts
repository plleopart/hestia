import { GrammyError, type Api, type InlineKeyboard } from "grammy";

type Value = string | number;
export type ScreenRow = readonly [label: string, value: Value];
export type Screen = {
  title: string;
  description?: string;
  rows?: readonly ScreenRow[];
  sections?: readonly { title: string; rows?: readonly ScreenRow[]; description?: string }[];
  note?: string;
  detectEntities?: boolean;
};

type Destination = {
  chat_id: number | string;
  business_connection_id?: string;
  message_thread_id?: number;
  direct_messages_topic_id?: number;
};

type RichMessageApi = {
  sendRichMessage(payload: Destination & {
    rich_message: { html: string; skip_entity_detection: boolean };
    reply_markup?: Pick<InlineKeyboard, "inline_keyboard">;
  }): Promise<{ message_id: number }>;
};

function escapeHtml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function renderScreen(screen: Screen) {
  const rich: string[] = [];
  const fallback: string[] = [];
  let remaining = 3900;

  function text(input: Value): string {
    if (remaining <= 8) return "";
    const raw = String(input).replace(/[\r\n]+/g, " ");
    // Reserve room for line breaks and row separators in the plain API's 4096-character limit.
    const limit = remaining - 8;
    const trimmed = raw.length > limit ? `${raw.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/, "")}…` : raw;
    remaining -= trimmed.length + 8;
    return escapeHtml(trimmed);
  }

  function paragraph(input?: string) {
    const value = input ? text(input) : "";
    if (!value) return;
    rich.push(`<p>${value}</p>`);
    fallback.push(value);
  }

  function table(rows?: readonly ScreenRow[]) {
    const cells: string[] = [];
    for (const [label, value] of rows ?? []) {
      if (remaining <= 16) break;
      const key = text(label);
      const body = text(value);
      if (!key || !body) break;
      cells.push(`<tr><td>${key}</td><td align="right"><b>${body}</b></td></tr>`);
      fallback.push(`${key} · <b>${body}</b>`);
    }
    if (cells.length) rich.push(`<table>${cells.join("")}</table>`);
  }

  const title = text(screen.title);
  rich.push(`<h2>${title}</h2>`);
  fallback.push(`<b>${title}</b>`);
  paragraph(screen.description);
  const note = screen.note ? text(screen.note) : "";
  if (screen.rows?.length || screen.sections?.length) {
    rich.push("<hr/>");
    fallback.push("", "────────────", "");
    table(screen.rows);
    for (const section of screen.sections ?? []) {
      const heading = text(section.title);
      if (!heading) break;
      rich.push(`<h3>${heading}</h3>`);
      fallback.push("", `<b>${heading}</b>`);
      paragraph(section.description);
      table(section.rows);
    }
  }
  if (note) {
    rich.push(`<p>${note}</p>`);
    fallback.push("", note);
  }
  return { rich: rich.join(""), fallback: fallback.join("\n") };
}

export async function sendScreen(api: Api, destination: Destination, screen: Screen, keyboard?: InlineKeyboard) {
  const { rich, fallback } = renderScreen(screen);
  const rows = keyboard?.inline_keyboard.filter((row) => row.length > 0);
  const replyMarkup = rows?.length ? { inline_keyboard: rows } : undefined;
  // The raw client supports Bot API methods introduced after the installed grammY types.
  const raw = api.raw as typeof api.raw & RichMessageApi;
  try {
    return await raw.sendRichMessage({
      ...destination,
      rich_message: { html: rich, skip_entity_detection: !screen.detectEntities },
      reply_markup: replyMarkup,
    });
  } catch (error) {
    if (!(error instanceof GrammyError) || (error.error_code !== 400 && error.error_code !== 404)) throw error;
    return raw.sendMessage({
      ...destination, text: fallback, parse_mode: "HTML",
      reply_markup: replyMarkup, link_preview_options: { is_disabled: true },
    });
  }
}
