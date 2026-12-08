import { DEFAULT_REFRESH, DEFAULT_TIME_FROM, HOME_LABEL, LOGS_LABEL, LOGS_TIME_FROM, MAX_QUERIES_PER_DASHBOARD, NAV_TAG, PLATFORM_SCOPE, SCHEMA_VERSION } from './constants';
import { navigationLinks } from './navigation';
import { packFor } from './packs';
import { AnyPack, IamNeed, ObservabilityManifest, PanelSpec, RenderCtx, RequiredTelemetry, Section, TELEMETRY, Telemetry } from './types';
import { dashboardUid, scopeOf, uidScope, validateManifest } from './validation';

// Pipeline de render (spec §2.3): manifiesto -> packs -> paneles -> dashboards JSON. Funcion PURA: mismo manifiesto, mismos bytes (G14).
// Sin fechas, sin aleatoriedad, sin acceso a disco ni a red; el orden de todo sale del orden del manifiesto.

/** Un dashboard generado, tal como lo ve quien navega (G23: lista EXACTAMENTE los generados, en el orden del manifiesto; `platform` primero). */
export interface CatalogEntry {
  uid: string;
  title: string;
  /** Texto corto del link de navegacion; unico en el catalogo. */
  label: string;
  scope: string;
  dest: 'main' | 'logs';
  /** Titulos de los `row` del dashboard, en orden. */
  sections: readonly string[];
}

export interface RenderResult {
  /** `dashboards/<uid>.json` -> contenido. */
  dashboards: ReadonlyMap<string, string>;
  catalog: readonly CatalogEntry[];
  /** `uid` del dashboard de inicio (el que abre el kiosco). */
  platformUid: string;
  /** Packs usados, con su version, ordenados por id. */
  usedPacks: readonly { id: string; version: string }[];
  requiredTelemetry: RequiredTelemetry;
}

/** Los paneles de UN target en un dashboard, bajo su encabezado. */
interface Group {
  section: Section;
  panels: PanelSpec[];
}

interface Bucket {
  scope: string;
  dest: 'main' | 'logs';
  title: string;
  label: string;
  groups: Group[];
  packs: Set<string>;
}

/** Titulo del `row` de una seccion: `<kind> · <what> <name>` (el nombre es el fisico del target, G1). */
export const sectionTitle = (s: Section): string => `${s.kind} · ${s.what ? `${s.what} ` : ''}${s.name}`;

const queryCount = (b: Bucket): number => b.groups.reduce((n, g) => n + g.panels.reduce((m, p) => m + ((p.panel.targets as readonly unknown[] | undefined)?.length ?? 0), 0), 0);

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

/** Lanza con TODOS los problemas del manifiesto si es invalido (G1). */
export function assertValidManifest(m: ObservabilityManifest): void {
  const problems = validateManifest(m);
  if (problems.length > 0) throw new Error(`Manifiesto de observabilidad invalido:\n- ${problems.join('\n- ')}`);
}

export function renderDashboards(m: ObservabilityManifest): RenderResult {
  assertValidManifest(m);
  const ctx: RenderCtx = { project: m.project, stage: m.stage, region: m.region, containerInsights: m.containerInsights };
  const buckets = new Map<string, Bucket>();
  const used = new Map<string, AnyPack>();
  let ciRendered = false;

  const bucketFor = (scope: string, dest: 'main' | 'logs', label: string): Bucket => {
    const key = `${scope}|${dest}`;
    let b = buckets.get(key);
    if (!b) {
      const what = dest === 'logs' ? `${label} · logs` : label;
      const nav = scope === PLATFORM_SCOPE ? (dest === 'logs' ? LOGS_LABEL : HOME_LABEL) : dest === 'logs' ? `${navName.get(scope) ?? scope} · logs` : (navName.get(scope) ?? scope);
      b = { scope, dest, title: `${capitalize(m.project)} · ${what} · ${m.stage}`, label: nav, groups: [], packs: new Set() };
      buckets.set(key, b);
    }
    return b;
  };
  // Nombre corto de cada servicio para la navegacion: su `label` o, si no lo tiene, su alcance.
  const navName = new Map<string, string>();
  for (const t of m.targets) if (t.kind === 'ecs-service') navName.set(scopeOf(t, m.project), t.label ?? scopeOf(t, m.project));
  // El dashboard de inicio existe siempre y es el primero.
  bucketFor(PLATFORM_SCOPE, 'main', PLATFORM_SCOPE);

  for (const t of m.targets) {
    const pack = packFor(t.kind);
    if (typeof (pack as { section?: unknown }).section !== 'function') throw new Error(`El pack ${JSON.stringify(pack.id)} no declara section() (G21): sin ella sus paneles no dirian que recurso dibujan`);
    used.set(pack.id, pack);
    const scope = scopeOf(t, m.project);
    const label = t.kind === 'ecs-service' ? (t.label ?? t.service) : PLATFORM_SCOPE;
    const byDest: Record<'main' | 'logs', PanelSpec[]> = { main: [], logs: [] };
    for (const spec of (pack as { render(t: unknown, c: RenderCtx): readonly PanelSpec[] }).render(t, ctx)) {
      // G11: un panel que lee Container Insights no se renderiza donde el cluster no lo tiene encendido.
      if (spec.requires?.includes('ECS/ContainerInsights')) {
        if (!ctx.containerInsights) continue;
        ciRendered = true;
      }
      byDest[spec.dest ?? 'main'].push(spec);
    }
    for (const dest of ['main', 'logs'] as const) {
      if (byDest[dest].length === 0) continue;
      const b = bucketFor(scope, dest, label);
      b.groups.push({ section: (pack as { section(t: unknown, d: 'main' | 'logs'): Section }).section(t, dest), panels: byDest[dest] });
      b.packs.add(`${pack.id}@${pack.version}`);
    }
  }

  // El catalogo: SOLO los dashboards que se generan (un alcance sin paneles no existe), en el orden del manifiesto.
  const live = [...buckets.values()].filter((b) => b.groups.length > 0);
  const catalog: CatalogEntry[] = live.map((b) => ({ uid: dashboardUid(m, uidScope(b.scope, b.dest)), title: b.title, label: b.label, scope: b.scope, dest: b.dest, sections: b.groups.map((g) => sectionTitle(g.section)) }));

  // G27: un dashboard que cobra demasiadas queries por refresco se rechaza, no se parte en silencio.
  const heavy = live.map((b, i) => ({ uid: catalog[i]!.uid, n: queryCount(b) })).filter((x) => x.n > MAX_QUERIES_PER_DASHBOARD);
  if (heavy.length > 0) {
    throw new Error(
      `Manifiesto de observabilidad invalido:\n- ${heavy.map((x) => `dashboard ${x.uid}: ${x.n} queries de CloudWatch (maximo ${MAX_QUERIES_PER_DASHBOARD}, G27): cada refresco las paga; declara menos targets en ese alcance (el selector \`dashboard\` por target llega con 0.3.0)`).join('\n- ')}`,
    );
  }

  const dashboards = new Map<string, string>();
  live.forEach((b, i) => {
    const uid = catalog[i]!.uid;
    dashboards.set(`dashboards/${uid}.json`, `${JSON.stringify(buildDashboard(uid, b, navigationLinks(catalog, uid)), null, 2)}\n`);
  });

  const namespaces = new Set<Telemetry>();
  for (const p of used.values()) for (const n of p.requires) namespaces.add(n);
  return {
    dashboards,
    catalog,
    platformUid: dashboardUid(m, PLATFORM_SCOPE),
    usedPacks: [...used.values()].map((p) => ({ id: p.id, version: p.version })).sort((a, b) => a.id.localeCompare(b.id)),
    requiredTelemetry: { containerInsights: ciRendered, namespaces: TELEMETRY.filter((n) => namespaces.has(n)) },
  };
}

/**
 * Rejilla de 24 columnas: los paneles fluyen de izquierda a derecha y saltan de fila al llenarse. Cada grupo abre con un `row` que fuerza fila nueva
 * (`x = 0`, `w = 24`, `h = 1`, sin colapsar). Los `id` son 1..n en orden.
 */
function layout(groups: readonly Group[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  for (const g of groups) {
    if (x > 0) {
      y += rowH;
      x = 0;
      rowH = 0;
    }
    out.push({ id: out.length + 1, gridPos: { h: 1, w: 24, x: 0, y }, type: 'row', title: sectionTitle(g.section), collapsed: false, panels: [] });
    y += 1;
    for (const s of g.panels) {
      if (x + s.w > 24) {
        y += rowH;
        x = 0;
        rowH = 0;
      }
      out.push({ id: out.length + 1, gridPos: { h: s.h, w: s.w, x, y }, ...s.panel });
      x += s.w;
      rowH = Math.max(rowH, s.h);
    }
  }
  return out;
}

function buildDashboard(uid: string, b: Bucket, links: Record<string, unknown>[]): Record<string, unknown> {
  const logs = b.dest === 'logs';
  return {
    annotations: { list: [{ builtIn: 1, datasource: { type: 'grafana', uid: '-- Grafana --' }, enable: true, hide: true, iconColor: 'rgba(0, 211, 255, 1)', name: 'Annotations & Alerts', type: 'dashboard' }] },
    description: `Generado por @nextep/grafana-observability. Packs: ${[...b.packs].sort().join(', ')}`,
    editable: false,
    graphTooltip: 0,
    links,
    // Los logs viven en su propio dashboard SIN autorefresco: Grafana no tiene refresco por panel y Logs Insights cobra por GB escaneado.
    refresh: logs ? '' : DEFAULT_REFRESH,
    schemaVersion: SCHEMA_VERSION,
    tags: logs ? [NAV_TAG, 'logs'] : [NAV_TAG],
    templating: {
      list: logs
        ? [{ name: 'filter', type: 'textbox', label: 'Filtro de logs', description: 'Texto a buscar en el mensaje del log (regex). Vacio = todos.', query: '', current: { text: '', value: '' }, options: [{ text: '', value: '', selected: true }], hide: 0, skipUrlSync: false }]
        : [],
    },
    time: { from: logs ? LOGS_TIME_FROM : DEFAULT_TIME_FROM, to: 'now' },
    timezone: 'browser',
    title: b.title,
    uid,
    panels: layout(b.groups),
  };
}

/** Lo que el Task Role necesita leer, derivado de los packs usados (sin duplicados, orden estable). El construct lo traduce a acciones y ARN. */
export function iamNeeds(m: ObservabilityManifest): readonly IamNeed[] {
  assertValidManifest(m);
  const seen = new Map<string, IamNeed>();
  for (const t of m.targets) {
    for (const need of (packFor(t.kind) as { iam(t: unknown): readonly IamNeed[] }).iam(t)) {
      seen.set(JSON.stringify(need), need);
    }
  }
  return [...seen.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => v);
}
