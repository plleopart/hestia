import { providers, type ProviderId } from "../providers";
import type { EventPayload, RunSummary } from "../monitor";
import type { Screen, ScreenRow } from "../telegram-screen";

export const nameOf = (id: string) => providers[id as ProviderId]?.label ?? id;
const euro = new Intl.NumberFormat("ca-ES", { style: "currency", currency: "EUR", maximumFractionDigits: 0 });
export const ca = {
  dashboard: {
    title: "🏛 Hestia",
    description: "Monitorització immobiliària personal.",
    status: "Estat",
    active: "🟢 Actiu",
    paused: "🟡 En pausa",
    searches: "Cerques configurades",
    properties: "Grups d’immobles",
    time: "Execució diària",
    today: "Avui",
  },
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
  noActiveSources: "No hi ha fonts actives.",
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
  screens: {
    help: "ℹ️ Ajuda",
    error: "⚠️ Avís",
    summary: "🏛 Hestia · Resum de l’execució",
    newProperty: "🏡 Nou immoble detectat",
    missingProperty: "🏠 Canvi de disponibilitat",
    area: "Superfície",
    rooms: "Habitacions",
    search: "Cerca",
    observedProperties: "Grups d’immobles observats",
    visibleOn: "Encara apareix a",
  },
  missingDraft: "Torna a iniciar el formulari des del menú.",
  networkError: "Error de connexió o resposta incompleta",
  labels: {
    properties: "Grups d’immobles (recompte provisional)", time: "Hora diària",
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

export function renderDashboard(
  data: { enabled: boolean; searches: number; properties: number; time: string; lastRun: Date | null },
  zone: string,
  now = new Date(),
): Screen {
  const { dashboard } = ca;
  const byDay = new Intl.DateTimeFormat("ca-ES", { dateStyle: "short", timeZone: zone });
  let latest: string = ca.unknownResult;
  if (data.lastRun) {
    const time = new Intl.DateTimeFormat("ca-ES", {
      hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: zone,
    }).format(data.lastRun);
    latest = byDay.format(data.lastRun) === byDay.format(now)
      ? `${dashboard.today}, ${time}` : formatDate(data.lastRun, zone);
  }
  const number = new Intl.NumberFormat("ca-ES");
  return {
    title: dashboard.title,
    description: dashboard.description,
    rows: [
      [dashboard.status, data.enabled ? dashboard.active : dashboard.paused],
      [dashboard.searches, number.format(data.searches)],
      [dashboard.properties, number.format(data.properties)],
      [dashboard.time, data.time],
      [ca.labels.latest, latest],
    ],
  };
}

export function reasonText(reason: string): string {
  if (reason === "Portal asked to retry later") return "El portal ha demanat que s’hi torni més tard";
  const status = /HTTP (\d+)/.exec(reason)?.[1];
  return status ? `El portal ha respost amb HTTP ${status}` : ca.networkError;
}

export function summarize(result: RunSummary): Screen {
  return {
    title: ca.screens.summary,
    rows: [
      [ca.labels.searchesComplete, `${result.completedSearches}/${result.searches}`],
      [ca.labels.sourceCount, `${result.completedSources}/${result.sources}`],
      [ca.screens.observedProperties, result.properties],
      [ca.labels.newProperties, result.newProperties],
      [ca.labels.missing, result.disappearances],
    ],
    sections: result.errors.length ? [{
      title: `${ca.labels.errors} · ${result.errors.length}`,
      rows: result.errors.slice(0, 7).map((error) => {
        const [search, provider, detail] = error.split(" · ");
        return [`${search} · ${nameOf(provider ?? "")}`, reasonText(detail ?? error)];
      }),
    }] : [],
  };
}

export function renderEvent(kind: string, payload: EventPayload): Screen {
  if (kind === "summary" && payload.summary) return summarize(payload.summary);
  const rows: ScreenRow[] = [[ca.screens.search, payload.searches.join(", ")]];
  if (kind === "source-error") return {
    title: ca.screens.error,
    description: `La font de ${nameOf(payload.provider ?? "")} ha fallat en dues execucions seguides.`,
    rows, note: "Consulta /status.", detectEntities: true,
  };
  if (kind === "all-missing") return {
    title: ca.screens.missingProperty, description: payload.title, rows,
    note: "L’immoble ha deixat d’aparèixer a tots els portals monitorats.",
  };
  if (kind === "portal-missing") {
    if (payload.visibleOn?.length) rows.push([ca.screens.visibleOn, payload.visibleOn.map(nameOf).join(", ")]);
    return {
      title: ca.screens.missingProperty, description: payload.title, rows,
      note: `L’immoble ha deixat d’aparèixer a ${nameOf(payload.provider ?? "")}.`,
    };
  }
  if (payload.area) rows.push([ca.screens.area, `${payload.area} m²`]);
  if (payload.rooms) rows.push([ca.screens.rooms, payload.rooms]);
  for (const link of payload.links?.slice(0, 8) ?? []) {
    if (link.price) rows.push([nameOf(link.provider), euro.format(link.price)]);
  }
  return { title: ca.screens.newProperty, description: payload.title, rows };
}
