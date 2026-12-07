import { DEFAULT_REFRESH, DEFAULT_TIME_FROM, LOGS_TIME_FROM, PLATFORM_SCOPE, SCHEMA_VERSION } from './constants';
import { packFor } from './packs';
import { AnyPack, IamNeed, ObservabilityManifest, PanelSpec, RenderCtx, RequiredTelemetry, TELEMETRY, Telemetry } from './types';
import { dashboardUid, scopeOf, uidScope, validateManifest } from './validation';

// Pipeline de render (spec §2.3): manifiesto -> packs -> paneles -> dashboards JSON. Funcion PURA: mismo manifiesto, mismos bytes (G14).
// Sin fechas, sin aleatoriedad, sin acceso a disco ni a red; el orden de todo sale del orden del manifiesto.

export interface RenderResult {
  /** `dashboards/<uid>.json` -> contenido. */
  dashboards: ReadonlyMap<string, string>;
  /** `uid` del dashboard de inicio (el que abre el kiosco). */
  platformUid: string;
  /** Packs usados, con su version, ordenados por id. */
  usedPacks: readonly { id: string; version: string }[];
  requiredTelemetry: RequiredTelemetry;
}

interface Bucket {
  scope: string;
  dest: 'main' | 'logs';
  title: string;
  panels: PanelSpec[];
  packs: Set<string>;
}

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
      b = { scope, dest, title: `${capitalize(m.project)} · ${what} · ${m.stage}`, panels: [], packs: new Set() };
      buckets.set(key, b);
    }
    return b;
  };
  // El dashboard de inicio existe siempre y es el primero.
  bucketFor(PLATFORM_SCOPE, 'main', PLATFORM_SCOPE);

  for (const t of m.targets) {
    const pack = packFor(t.kind);
    used.set(pack.id, pack);
    const scope = scopeOf(t);
    const label = t.kind === 'ecs-service' ? (t.label ?? t.service) : PLATFORM_SCOPE;
    for (const spec of (pack as { render(t: unknown, c: RenderCtx): readonly PanelSpec[] }).render(t, ctx)) {
      // G11: un panel que lee Container Insights no se renderiza donde el cluster no lo tiene encendido.
      if (spec.requires?.includes('ECS/ContainerInsights')) {
        if (!ctx.containerInsights) continue;
        ciRendered = true;
      }
      const b = bucketFor(scope, spec.dest ?? 'main', label);
      b.panels.push(spec);
      b.packs.add(`${pack.id}@${pack.version}`);
    }
  }

  const dashboards = new Map<string, string>();
  for (const b of buckets.values()) {
    if (b.panels.length === 0) continue;
    const uid = dashboardUid(m, uidScope(b.scope, b.dest));
    dashboards.set(`dashboards/${uid}.json`, `${JSON.stringify(buildDashboard(uid, b), null, 2)}\n`);
  }

  const namespaces = new Set<Telemetry>();
  for (const p of used.values()) for (const n of p.requires) namespaces.add(n);
  return {
    dashboards,
    platformUid: dashboardUid(m, PLATFORM_SCOPE),
    usedPacks: [...used.values()].map((p) => ({ id: p.id, version: p.version })).sort((a, b) => a.id.localeCompare(b.id)),
    requiredTelemetry: { containerInsights: ciRendered, namespaces: TELEMETRY.filter((n) => namespaces.has(n)) },
  };
}

/** Rejilla de 24 columnas: los paneles fluyen de izquierda a derecha y saltan de fila al llenarse. Los `id` son 1..n en orden. */
function layout(specs: readonly PanelSpec[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  let x = 0;
  let y = 0;
  let rowH = 0;
  specs.forEach((s, i) => {
    if (x + s.w > 24) {
      y += rowH;
      x = 0;
      rowH = 0;
    }
    out.push({ id: i + 1, gridPos: { h: s.h, w: s.w, x, y }, ...s.panel });
    x += s.w;
    rowH = Math.max(rowH, s.h);
  });
  return out;
}

function buildDashboard(uid: string, b: Bucket): Record<string, unknown> {
  const logs = b.dest === 'logs';
  return {
    annotations: { list: [{ builtIn: 1, datasource: { type: 'grafana', uid: '-- Grafana --' }, enable: true, hide: true, iconColor: 'rgba(0, 211, 255, 1)', name: 'Annotations & Alerts', type: 'dashboard' }] },
    description: `Generado por @nextep/grafana-observability. Packs: ${[...b.packs].sort().join(', ')}`,
    editable: false,
    graphTooltip: 0,
    links: [],
    // Los logs viven en su propio dashboard SIN autorefresco: Grafana no tiene refresco por panel y Logs Insights cobra por GB escaneado.
    refresh: logs ? '' : DEFAULT_REFRESH,
    schemaVersion: SCHEMA_VERSION,
    tags: logs ? ['nextep-obs', 'logs'] : ['nextep-obs'],
    templating: {
      list: logs
        ? [{ name: 'filter', type: 'textbox', label: 'Filtro de logs', description: 'Texto a buscar en el mensaje del log (regex). Vacio = todos.', query: '', current: { text: '', value: '' }, options: [{ text: '', value: '', selected: true }], hide: 0, skipUrlSync: false }]
        : [],
    },
    time: { from: logs ? LOGS_TIME_FROM : DEFAULT_TIME_FROM, to: 'now' },
    timezone: 'browser',
    title: b.title,
    uid,
    panels: layout(b.panels),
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
