import { providers, type ProviderId } from "../providers";
import type { EventPayload, RunSummary } from "../monitor";

export const nameOf = (id: string) => providers[id as ProviderId]?.label ?? id;
const euro = new Intl.NumberFormat("ca-ES", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
export const ca = {
  title: "🏛 Hestia\nMonitorització immobiliària personal",
  searches: "🔎 Les meves cerques", add: "➕ Afegir cerca", schedule: "🕒 Programació",
  run: "▶️ Executar ara", recent: "🏡 Nous immobles", status: "📊 Estat del servei",
  back: "↩️ Tornar", home: "🏠 Menú principal", cancel: "Cancel·lar", cancelled: "Operació cancel·lada.",
  busy: "Ja hi ha una execució en curs.", started: "Execució iniciada. T’avisaré quan acabi.",
  genericError: "No s’ha pogut completar l’operació. Consulta l’estat del servei.",
  askName: "Quin nom vols donar a aquesta cerca?", askUrl: "Envia’m la URL pública del llistat que vols monitoritzar.",
  invalidName: "Escriu un nom d’entre 1 i 60 caràcters.",
  badUrl: "Aquesta URL no correspon a un llistat admès d’Idealista, Fotocasa, Habitaclia o Yaencontre.",
  duplicateUrl: "Aquesta URL ja és dins de la cerca.",
  addAnother: "➕ Afegir una altra URL", saveSearch: "✅ Desar la cerca", addSource: "➕ Afegir URL",
  missingSearch: "Aquesta cerca ja no és disponible.", missingSource: "Aquesta font ja no és disponible.",
  noSearches: "Encara no tens cap cerca.", noSources: "Aquesta cerca no té fonts actives.",
  pending: "Pendent d’inicialització", active: "Activa", paused: "En pausa", resume: "▶️ Activar", pause: "⏸ Pausar",
  remove: "🗑 Eliminar", archive: "📦 Arxivades", restore: "♻️ Restaurar", yesRemove: "Sí, eliminar",
  saved: "✅ Cerca desada.", sourceAdded: "✅ Font desada.", removed: "S’ha arxivat i se n’ha conservat l’historial.",
  confirmSearch: "Vols eliminar aquesta cerca i aturar-ne la monitorització?",
  confirmSource: "Vols eliminar aquesta font de la cerca?",
  changeTime: "🕒 Canviar hora", askTime: "Escriu l’hora diària en format HH:mm, per exemple 08:00.",
  badTime: "L’hora ha de tenir el format HH:mm i estar entre 00:00 i 23:59.",
  timeSaved: "S’ha desat l’hora de l’execució diària.", schedulePaused: "Execucions automàtiques en pausa.",
  scheduleResumed: "Execucions automàtiques activades.", emptyEvents: "Encara no hi ha descobertes noves.",
  emptyRuns: "Encara no hi ha execucions.", older: "◀ Anterior", newer: "Següent ▶",
  unknownResult: "Pendent", partial: "Parcial", failed: "Amb errors", complete: "Completa", running: "En curs",
  missingDraft: "Torna a iniciar el formulari des del menú.",
  networkError: "Error de connexió o resposta incompleta",
  labels: {
    searches: "Cerques actives", properties: "Grups d’immobles (recompte provisional)", time: "Hora diària",
    sources: "Fonts", sourceCount: "Fonts completades", newProperties: "Nous immobles",
    missing: "Canvis de disponibilitat", latest: "Última execució", lastSeen: "Últim llistat complet",
    nextAllowed: "El portal demana esperar fins a",
    result: "Anuncis recuperats", errors: "Errors de fonts", zone: "Zona horària", recentRuns: "Últimes execucions",
    lastScheduled: "Últim dia programat", statuses: "Estat de les fonts", searchesComplete: "Cerques completades",
  },
  commands: {
    start: "Menú principal", help: "Ajuda", add: "Afegir una cerca", list: "Llistar les cerques",
    remove: "Eliminar una cerca", schedule: "Configurar l’hora d’execució", run: "Executar les cerques ara",
    status: "Consultar l’estat del servei", pause: "Pausar les execucions automàtiques",
    resume: "Reactivar les execucions automàtiques", new: "Consultar els últims immobles nous", cancel: "Cancel·lar l’operació actual",
  },
} as const;

export function statusText(value?: string): string {
  if (value === "running") return ca.running;
  if (value === "complete") return ca.complete;
  if (value === "partial") return ca.partial;
  if (value === "deferred") return "Ajornada";
  return value ? ca.failed : ca.unknownResult;
}

export function formatDate(date: Date, zone: string): string {
  return new Intl.DateTimeFormat("ca-ES", { dateStyle: "short", timeStyle: "short", timeZone: zone }).format(date);
}

export function reasonText(reason: string): string {
  if (reason === "Portal asked to retry later") return "El portal ha demanat que s’hi torni més tard";
  const status = /HTTP (\d+)/.exec(reason)?.[1];
  return status ? `El portal ha respost amb HTTP ${status}` : ca.networkError;
}

export function summarize(result: RunSummary): string {
  return [
    "🏛 Hestia — Resum de l’execució",
    `${ca.labels.searchesComplete}: ${result.completedSearches}/${result.searches}`,
    `${ca.labels.sourceCount}: ${result.completedSources}/${result.sources}`,
    `Grups d’immobles observats: ${result.properties}`,
    `${ca.labels.newProperties}: ${result.newProperties}`,
    `${ca.labels.missing}: ${result.disappearances}`,
    ...(result.errors.length ? [`${ca.labels.errors}: ${result.errors.length}`,
      ...result.errors.slice(0, 7).map((error) => {
        const [search, provider, detail] = error.split(" · ");
        return `• ${search} · ${nameOf(provider ?? "")} · ${reasonText(detail ?? error)}`;
      })] : []),
  ].join("\n");
}

export function renderEvent(kind: string, payload: EventPayload): string {
  if (kind === "summary" && payload.summary) return summarize(payload.summary);
  const searches = `🔎 ${payload.searches.join(", ")}`;
  if (kind === "source-error") return `⚠️ La font de ${nameOf(payload.provider ?? "")} ha fallat en dues execucions seguides.\n${searches}\nConsulta /status.`;
  if (kind === "all-missing") return [ "🏠 L’immoble ha deixat d’aparèixer a tots els portals monitorats", payload.title, searches ].filter(Boolean).join("\n");
  if (kind === "portal-missing") {
    return [`🏠 L’immoble ha deixat d’aparèixer a ${nameOf(payload.provider ?? "")}`, payload.title, searches,
      payload.visibleOn?.length ? `Encara apareix a ${payload.visibleOn.map(nameOf).join(", ")}.` : undefined].filter(Boolean).join("\n");
  }
  const links = payload.links ?? [];
  return [
    "🏡 Nou immoble detectat", payload.title, searches,
    payload.area ? `📐 ${payload.area} m²` : undefined,
    payload.rooms ? `🛏 ${payload.rooms} habitacions` : undefined,
    ...links.slice(0, 8).map((link) => `🌐 ${nameOf(link.provider)}${link.price ? ` · ${euro.format(link.price)}` : ""}`),
  ].filter(Boolean).join("\n");
}
