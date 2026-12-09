import { ALLOWED_REFRESH, LOGS_TIME_RANGES, MAX_UID_LENGTH, NAV_TAG } from './constants';
import { kioskPath, NavEntry } from './navigation';
import { PACKS } from './packs';
import { albAnchor, targetGroupAnchor } from './panels';
import { ObservabilityManifest, SECTION_KINDS } from './types';

// Linters de los guards G2, G3 y G10. Son funciones puras sobre texto/JSON: los gates los aplican a TODOS los packs descubiertos por disco, y el
// nivel N3 (`extraDashboardsDir`, dashboards a mano) pasara por los mismos. Cada mensaje empieza por `<archivo o uid>:`.

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Allowed {
  /** Terminos anclados que un `SEARCH` puede llevar (`app/<balanceador>/`, `targetgroup/<tg>/`). */
  anchors: Set<string>;
  /** Valores de dimension exactos permitidos (cluster, servicio, instancia). */
  dimensionValues: Set<string>;
  logGroups: Set<string>;
}

/** Lo que el manifiesto permite consultar: nada mas. */
export function allowedFromManifest(m: ObservabilityManifest): Allowed {
  const a: Allowed = { anchors: new Set(), dimensionValues: new Set(), logGroups: new Set() };
  for (const t of m.targets) {
    switch (t.kind) {
      case 'ecs-service':
        a.dimensionValues.add(t.cluster).add(t.service);
        if (t.options?.targetGroupName) a.anchors.add(targetGroupAnchor(t.options.targetGroupName));
        if (t.options?.logGroup) a.logGroups.add(t.options.logGroup);
        break;
      case 'alb':
        a.anchors.add(albAnchor(t.loadBalancerName));
        break;
      case 'rds-instance':
        a.dimensionValues.add(t.instanceIdentifier);
        break;
      case 'logs':
        t.logGroups.forEach((g) => a.logGroups.add(g));
        break;
    }
  }
  return a;
}

const SEARCH = /SEARCH\('([^']*)'/g;
const UNRESOLVED = /__[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*__/;
/** Variables de dashboard permitidas en una query: solo el filtro de logs. */
const ALLOWED_VARIABLES = new Set(['filter']);

/**
 * G2 + G3 sobre UN dashboard ya renderizado (JSON o texto). `file` es lo que se imprime como culpable.
 *  G2: toda query referencia un nombre exacto del manifiesto; ningun `__X__` sin resolver; ningun `SEARCH` sin termino anclado.
 *  G3: `editable: false`, `uid` valido, sin `id` raiz, refresco >= 1 m (un dashboard con logs: sin autorefresco y rango corto), ids de panel unicos.
 */
export function lintDashboard(raw: string | Json, m: ObservabilityManifest, file: string): string[] {
  const out: string[] = [];
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  let d: unknown;
  try {
    d = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return [`${file}: no es JSON valido (${(e as Error).message})`];
  }
  if (!isObj(d)) return [`${file}: la raiz debe ser un objeto`];
  const allowed = allowedFromManifest(m);

  if (UNRESOLVED.test(text)) out.push(`${file}: queda un marcador sin resolver (${text.match(UNRESOLVED)?.[0]}); los nombres exactos se sustituyen en el render`);
  for (const v of text.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
    if (!ALLOWED_VARIABLES.has(v[1] ?? '')) out.push(`${file}: variable $${v[1]} no permitida (solo ${[...ALLOWED_VARIABLES].map((x) => `$${x}`).join(', ')})`);
  }

  // --- G3 ---
  if (d.editable !== false) out.push(`${file}: "editable" debe ser false (es ${JSON.stringify(d.editable)})`);
  if (typeof d.uid !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(d.uid) || d.uid.length > MAX_UID_LENGTH) out.push(`${file}: "uid" debe ser minusculas/digitos/guiones y <= ${MAX_UID_LENGTH} caracteres (es ${JSON.stringify(d.uid)})`);
  if ('id' in d && d.id !== null) out.push(`${file}: "id" raiz presente; un dashboard provisionado va sin id`);
  if (typeof d.title !== 'string' || d.title.length === 0) out.push(`${file}: falta "title"`);

  const panels = Array.isArray(d.panels) ? d.panels.filter(isObj) : [];
  const ids = new Set<unknown>();
  for (const p of panels) {
    if (ids.has(p.id)) out.push(`${file}: id de panel repetido (${JSON.stringify(p.id)})`);
    ids.add(p.id);
  }
  const hasLogs = panels.some((p) => p.type === 'logs' || (Array.isArray(p.targets) && p.targets.some((t) => isObj(t) && t.queryMode === 'Logs')));
  const refresh = d.refresh;
  const time = isObj(d.time) ? d.time : {};
  if (hasLogs) {
    if (refresh !== '') out.push(`${file}: un dashboard con paneles de logs no autorefresca ("refresh" debe ser "", es ${JSON.stringify(refresh)}): Logs Insights cobra por GB escaneado`);
    if (!(LOGS_TIME_RANGES as readonly unknown[]).includes(time.from)) out.push(`${file}: el rango de un dashboard de logs debe ser corto (${LOGS_TIME_RANGES.join(', ')}); es ${JSON.stringify(time.from)}`);
  } else if (!(ALLOWED_REFRESH as readonly unknown[]).includes(refresh)) {
    out.push(`${file}: "refresh" debe ser uno de ${ALLOWED_REFRESH.join(', ')} (minimo 1m; es ${JSON.stringify(refresh)})`);
  }

  // --- G2: cada query de cada panel ---
  for (const p of panels) {
    const targets = Array.isArray(p.targets) ? p.targets.filter(isObj) : [];
    for (const t of targets) {
      const at = `${file}: panel ${JSON.stringify(p.title)} query ${JSON.stringify(t.refId)}`;
      if (t.queryMode === 'Logs') {
        const groups = Array.isArray(t.logGroups) ? t.logGroups.filter(isObj) : [];
        if (groups.length === 0) out.push(`${at}: query de logs sin log groups`);
        for (const g of groups) if (!allowed.logGroups.has(String(g.name))) out.push(`${at}: el log group ${JSON.stringify(g.name)} no esta en el manifiesto`);
        continue;
      }
      const expression = typeof t.expression === 'string' ? t.expression : '';
      // El frontend de Grafana descarta (no la envia, el panel dice "No data") una query de CloudWatch sin modo explicito: sin
      // `metricEditorMode` la toma por constructor sin metrica. Expresion = Code (1); metrica directa = Builder (0); ambas `metricQueryType: 0`.
      const wantMode = expression !== '' ? 1 : 0;
      if (t.metricQueryType !== 0 || t.metricEditorMode !== wantMode) {
        out.push(`${at}: debe declarar "metricQueryType": 0 y "metricEditorMode": ${wantMode} (${wantMode === 1 ? 'expresion' : 'metrica directa'}); sin ellos el frontend de Grafana la descarta y el panel muestra "No data" (es ${JSON.stringify({ metricQueryType: t.metricQueryType, metricEditorMode: t.metricEditorMode })})`);
      }
      if (expression !== '') {
        for (const s of expression.matchAll(SEARCH)) {
          const term = s[1] ?? '';
          if (![...allowed.anchors].some((anchor) => term.includes(anchor))) {
            out.push(`${at}: SEARCH sin un termino anclado del manifiesto (${[...allowed.anchors].join(', ') || 'ninguno declarado'}); un nombre suelto casa por subcadena con otros recursos: ${term}`);
          }
        }
        continue;
      }
      // Query de metrica directa: dimensiones exactas y valores del manifiesto.
      const dims = isObj(t.dimensions) ? t.dimensions : {};
      if (t.matchExact !== true) out.push(`${at}: "matchExact" debe ser true en una query de metrica directa`);
      if (Object.keys(dims).length === 0) out.push(`${at}: sin dimensiones (leeria toda la cuenta)`);
      for (const [k, v] of Object.entries(dims)) {
        if (typeof v !== 'string' || !allowed.dimensionValues.has(v)) out.push(`${at}: la dimension ${k}=${JSON.stringify(v)} no es un nombre exacto del manifiesto`);
      }
    }
  }
  return out;
}

/** G3 (provider): solo lectura. Texto plano a proposito: el paquete no depende de un parser de YAML. */
export function lintProvider(yaml: string, file: string): string[] {
  const out: string[] = [];
  for (const [key, want] of [['allowUiUpdates', 'false'], ['disableDeletion', 'true'], ['editable', 'false']] as const) {
    if (!new RegExp(`^\\s*${key}:\\s*${want}\\s*$`, 'm').test(yaml)) out.push(`${file}: el provider debe declarar ${key}: ${want}`);
  }
  return out;
}

/** G10: version exacta de Grafana, sin `latest` ni rangos. */
export function lintDockerfile(text: string, file: string): string[] {
  const from = text.split('\n').find((l) => /^FROM\s/i.test(l.trim()));
  if (!from) return [`${file}: no hay una linea FROM`];
  const m = /^FROM\s+grafana\/grafana:(\S+)\s*$/i.exec(from.trim());
  if (!m) return [`${file}: la imagen base debe ser grafana/grafana:<semver exacto> (es "${from.trim()}")`];
  if (!/^\d+\.\d+\.\d+$/.test(m[1] ?? '')) return [`${file}: la version de Grafana debe ser semver exacto, sin latest ni rangos (es "${m[1]}")`];
  return [];
}

/**
 * G21 sobre UN dashboard ya renderizado: el primer panel es un `row`; todo panel que no es `row` cae bajo uno; el titulo de cada `row` empieza por
 * un tipo del catalogo cerrado (`SectionKind`) y contiene el nombre FISICO de un target del manifiesto (nunca un Token ni un nombre inventado).
 */
export function lintSections(raw: string | Json, m: ObservabilityManifest, file: string): string[] {
  const out: string[] = [];
  let d: unknown;
  try {
    d = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return [`${file}: no es JSON valido (${(e as Error).message})`];
  }
  if (!isObj(d)) return [`${file}: la raiz debe ser un objeto`];
  const panels = Array.isArray(d.panels) ? d.panels.filter(isObj) : [];
  if (panels.length === 0) return [`${file}: un dashboard sin paneles no deberia existir`];
  if (panels[0]?.type !== 'row') out.push(`${file}: el primer panel debe ser un "row" de seccion (es ${JSON.stringify(panels[0]?.type)}): un dashboard dice que es cada cosa`);

  const names = new Set<string>();
  for (const t of m.targets) {
    const pack = PACKS.find((p) => p.appliesTo === t.kind) as { section(t: unknown, dest: 'main' | 'logs'): { name: string } } | undefined;
    if (!pack) continue;
    for (const dest of ['main', 'logs'] as const) names.add(pack.section(t, dest).name);
  }
  let rows = 0;
  let seenRow = false;
  for (const p of panels) {
    if (p.type !== 'row') {
      if (!seenRow) out.push(`${file}: el panel ${JSON.stringify(p.title)} no tiene un "row" antes: cada panel cae bajo una seccion`);
      continue;
    }
    seenRow = true;
    rows++;
    const title = typeof p.title === 'string' ? p.title : '';
    const kind = SECTION_KINDS.find((k) => title === k || title.startsWith(`${k} · `));
    if (!kind) out.push(`${file}: el "row" ${JSON.stringify(title)} debe empezar por un tipo de seccion del catalogo (${SECTION_KINDS.join(', ')}) seguido de " · "`);
    if (![...names].some((n) => title.includes(n))) out.push(`${file}: el "row" ${JSON.stringify(title)} no contiene el nombre fisico de ningun target del manifiesto`);
    if (p.collapsed !== false) out.push(`${file}: el "row" ${JSON.stringify(title)} debe ir sin colapsar ("collapsed": false): en el kiosco nadie puede abrirlo`);
  }
  if (rows === 0) out.push(`${file}: no hay ningun "row" de seccion`);
  return out;
}

/**
 * G22 sobre UN dashboard ya renderizado (A', spike S1): un `link` por cada OTRO dashboard del catalogo, con la URL de kiosco ya armada; ninguno
 * al propio dashboard ni a un `uid` fuera del catalogo; nunca `_dash.hideLinks` (con ese flag Grafana no pinta los links); el tag de navegacion presente.
 */
export function lintNavigation(raw: string | Json, catalog: readonly NavEntry[], file: string): string[] {
  const out: string[] = [];
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw);
  let d: unknown;
  try {
    d = typeof raw === 'string' ? JSON.parse(raw) : raw;
  } catch (e) {
    return [`${file}: no es JSON valido (${(e as Error).message})`];
  }
  if (!isObj(d)) return [`${file}: la raiz debe ser un objeto`];
  if (text.includes('_dash.hideLinks')) out.push(`${file}: lleva "_dash.hideLinks": con ese flag Grafana no pinta los links de navegacion`);
  if (!Array.isArray(d.tags) || !d.tags.includes(NAV_TAG)) out.push(`${file}: le falta el tag "${NAV_TAG}"`);
  const uid = typeof d.uid === 'string' ? d.uid : '';
  if (!catalog.some((e) => e.uid === uid)) out.push(`${file}: el uid ${JSON.stringify(uid)} no esta en el catalogo`);
  const links = Array.isArray(d.links) ? d.links.filter(isObj) : [];
  const want = new Map(catalog.filter((e) => e.uid !== uid).map((e) => [kioskPath(e.uid, e.dest), e]));
  const seen = new Set<string>();
  for (const l of links) {
    const url = typeof l.url === 'string' ? l.url : '';
    if (l.type !== 'link') out.push(`${file}: el link ${JSON.stringify(l.title)} debe ser type "link" con la URL de kiosco ya armada (un link por tag pierde "kiosk" al saltar)`);
    if (!want.has(url)) out.push(`${file}: el link ${JSON.stringify(l.title)} apunta a ${JSON.stringify(url)}, que no es el kiosco de otro dashboard del catalogo`);
    if (seen.has(url)) out.push(`${file}: link repetido a ${JSON.stringify(url)}`);
    seen.add(url);
  }
  for (const [url, e] of want) if (!seen.has(url)) out.push(`${file}: falta el link a ${JSON.stringify(e.label)} (${e.uid}): un dashboard no puede quedar huerfano`);
  return out;
}
