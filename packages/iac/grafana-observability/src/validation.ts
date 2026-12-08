import { HOME_LABEL, LOGS_LABEL, LOGS_SUFFIX, MAX_UID_LENGTH, PLATFORM_SCOPE, RESERVED_SCOPES } from './constants';
import { ObservabilityManifest, Target } from './types';

// G1: el manifiesto se valida antes de renderizar. Cada mensaje empieza por la ruta del campo culpable (`targets[1].service`).

/** Un Token de CDK en forma de string (`${Token[TOKEN.12]}`). Sin valor al sintetizar: no se puede hornear en un JSON. */
const TOKEN = /\$\{Token\[/;
const PROJECT = /^[a-z][a-z0-9-]{0,24}$/;
const STAGE = /^[a-z][a-z0-9-]{0,14}$/;
const REGION = /^[a-z]{2}(-[a-z]+)+-\d$/;
/** Nombres fisicos de recursos: minusculas, digitos y guiones (la convencion de naming de los proyectos). */
const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Log groups: AWS admite mayusculas, `/`, `_`, `.`, `-`; nunca comodines. */
const LOG_GROUP = /^[A-Za-z0-9/_.-]{1,512}$/;

const isString = (v: unknown): v is string => typeof v === 'string';

function checkName(out: string[], path: string, v: unknown, pattern: RegExp = NAME): void {
  if (!isString(v) || v.length === 0) {
    out.push(`${path}: debe ser un string no vacio (es ${JSON.stringify(v)})`);
  } else if (TOKEN.test(v)) {
    out.push(`${path}: es un Token de CDK; los nombres del manifiesto deben ser strings fisicos y deterministas (p. ej. \`shop-\${stage}-db\`), porque el JSON se hornea en la imagen al sintetizar`);
  } else if (!pattern.test(v)) {
    out.push(`${path}: ${JSON.stringify(v)} no cumple ${pattern} (minusculas, digitos y guiones; sin comodines)`);
  }
}

function checkNumber(out: string[], path: string, v: unknown, min: number, max: number): void {
  if (v === undefined) return;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) out.push(`${path}: debe ser un numero entre ${min} y ${max} (es ${JSON.stringify(v)})`);
}

/**
 * Alcance de un target: su propio servicio (ECS) o `platform` (borde, datos y logs sueltos). El alcance de un servicio es su nombre SIN el prefijo
 * `<project>-` si lo tiene (`shop-erp` -> `erp`): el `uid` ya lleva el proyecto y `shop-dev-shop-erp` no se defiende (D3). Si el nombre empieza
 * distinto, se queda igual. Irreversible en cuanto haya URLs publicadas (I1).
 */
export function scopeOf(target: Target, project: string): string {
  if (target.kind !== 'ecs-service') return PLATFORM_SCOPE;
  const prefix = `${project}-`;
  return target.service.startsWith(prefix) && target.service.length > prefix.length ? target.service.slice(prefix.length) : target.service;
}

/** Sufijo de `uid` segun el destino: `main` = el alcance; `logs` = su dashboard de logs (`platform` -> `logs`, `<servicio>` -> `<servicio>-logs`). */
export function uidScope(scope: string, dest: 'main' | 'logs'): string {
  if (dest === 'main') return scope;
  return scope === PLATFORM_SCOPE ? LOGS_SUFFIX : `${scope}-${LOGS_SUFFIX}`;
}

/** `uid` determinista `<project>-<stage>-<alcance>` (irreversible: URLs, favoritos e iframes lo referencian). */
export function dashboardUid(m: Pick<ObservabilityManifest, 'project' | 'stage'>, scope: string): string {
  return `${m.project}-${m.stage}-${scope}`;
}

/** Devuelve los problemas del manifiesto; vacio = valido. No lanza: el construct decide como fallar. */
export function validateManifest(m: ObservabilityManifest): string[] {
  const out: string[] = [];
  checkName(out, 'project', m.project, PROJECT);
  checkName(out, 'stage', m.stage, STAGE);
  checkName(out, 'region', m.region, REGION);
  if (typeof m.containerInsights !== 'boolean') out.push(`containerInsights: debe ser boolean (es ${JSON.stringify(m.containerInsights)}); lo dice el cluster`);
  if (!Array.isArray(m.targets) || m.targets.length === 0) {
    out.push('targets: debe declarar al menos un target');
    return out;
  }

  const seen = new Map<string, string>();
  const claim = (key: string, path: string): void => {
    const prev = seen.get(key);
    if (prev) out.push(`${path}: duplicado de ${prev} (${key})`);
    else seen.set(key, path);
  };

  m.targets.forEach((t, i) => {
    const at = `targets[${i}]`;
    switch (t.kind) {
      case 'ecs-service':
        checkName(out, `${at}.cluster`, t.cluster);
        checkName(out, `${at}.service`, t.service);
        if (isString(t.service)) claim(`ecs-service:${t.cluster}/${t.service}`, `${at}.service`);
        if (t.options?.targetGroupName !== undefined) checkName(out, `${at}.options.targetGroupName`, t.options.targetGroupName);
        if (t.options?.logGroup !== undefined) checkName(out, `${at}.options.logGroup`, t.options.logGroup, LOG_GROUP);
        checkNumber(out, `${at}.options.cpuWarnPct`, t.options?.cpuWarnPct, 1, 100);
        checkNumber(out, `${at}.options.memoryWarnPct`, t.options?.memoryWarnPct, 1, 100);
        break;
      case 'alb':
        checkName(out, `${at}.loadBalancerName`, t.loadBalancerName);
        if (isString(t.loadBalancerName)) claim(`alb:${t.loadBalancerName}`, `${at}.loadBalancerName`);
        checkNumber(out, `${at}.options.latencyWarnSeconds`, t.options?.latencyWarnSeconds, 0.01, 60);
        break;
      case 'rds-instance':
        checkName(out, `${at}.instanceIdentifier`, t.instanceIdentifier);
        if (isString(t.instanceIdentifier)) claim(`rds-instance:${t.instanceIdentifier}`, `${at}.instanceIdentifier`);
        if (t.burstable !== undefined && typeof t.burstable !== 'boolean') out.push(`${at}.burstable: debe ser boolean`);
        checkNumber(out, `${at}.options.cpuWarnPct`, t.options?.cpuWarnPct, 1, 100);
        checkNumber(out, `${at}.options.freeStorageWarnGiB`, t.options?.freeStorageWarnGiB, 0.1, 100000);
        break;
      case 'logs':
        if (!Array.isArray(t.logGroups) || t.logGroups.length === 0) out.push(`${at}.logGroups: debe declarar al menos un log group`);
        else t.logGroups.forEach((g: unknown, j: number) => checkName(out, `${at}.logGroups[${j}]`, g, LOG_GROUP));
        if (!isString(t.label) || t.label.length === 0) out.push(`${at}.label: obligatorio en un target de logs`);
        break;
      default:
        out.push(`${at}.kind: ${JSON.stringify((t as { kind?: unknown }).kind)} no es un tipo de target conocido (ecs-service, alb, rds-instance, logs)`);
    }
  });

  // El dashboard de inicio (`platform`) no puede quedar vacio: es lo que abre el kiosco.
  if (!m.targets.some((t) => t.kind === 'alb' || t.kind === 'rds-instance')) {
    out.push('targets: se necesita al menos un target `alb` o `rds-instance` para el dashboard `platform` (el de inicio del kiosco)');
  }

  // `uid` de cada dashboard posible (G23): unicos, de 40 caracteres como maximo (limite de Grafana), sin el prefijo del proyecto repetido y sin tomar
  // un alcance reservado.
  if (isString(m.project) && isString(m.stage)) {
    const uids = new Map<string, string>();
    const add = (scope: string, dest: 'main' | 'logs', path: string): void => {
      const uid = dashboardUid(m, uidScope(scope, dest));
      const prev = uids.get(uid);
      if (prev) out.push(`${path}: el uid ${JSON.stringify(uid)} ya lo usa ${prev}; renombra el servicio`);
      else uids.set(uid, path);
      if (uid.length > MAX_UID_LENGTH) out.push(`${path}: el uid ${JSON.stringify(uid)} tiene ${uid.length} caracteres; Grafana admite ${MAX_UID_LENGTH}. Acorta el nombre del servicio`);
      if (uid.startsWith(`${m.project}-${m.stage}-${m.project}-`)) out.push(`${path}: el uid ${JSON.stringify(uid)} repite el proyecto (\`${m.project}-\`); el alcance de un servicio ya pierde ese prefijo una vez: renombra el servicio`);
    };
    add(PLATFORM_SCOPE, 'main', 'platform');
    // Etiquetas de navegacion (el texto de cada link): unicas en el catalogo, o dos botones dicen lo mismo y no se sabe a cual saltar.
    const labels = new Map<string, string>([[HOME_LABEL, 'platform'], [LOGS_LABEL, 'platform (logs)']]);
    const claimLabel = (label: string, path: string): void => {
      const prev = labels.get(label);
      if (prev) out.push(`${path}: la etiqueta de navegacion ${JSON.stringify(label)} ya la usa ${prev}; cambia el \`label\` del servicio`);
      else labels.set(label, path);
    };
    m.targets.forEach((t, i) => {
      if (t.kind === 'ecs-service' && isString(t.service)) {
        const scope = scopeOf(t, m.project);
        const name = t.label ?? scope;
        claimLabel(name, `targets[${i}].label`);
        claimLabel(`${name} · logs`, `targets[${i}].label (logs)`);
        if ((RESERVED_SCOPES as readonly string[]).includes(scope)) {
          out.push(`targets[${i}].service: el alcance ${JSON.stringify(scope)} (de ${JSON.stringify(t.service)}) esta reservado (${RESERVED_SCOPES.join(', ')}): colisiona con un dashboard del propio paquete; renombra el servicio`);
        } else {
          add(scope, 'main', `targets[${i}].service`);
          add(scope, 'logs', `targets[${i}].service (logs)`);
        }
      }
      if (t.kind === 'logs') add(PLATFORM_SCOPE, 'logs', `targets[${i}] (logs)`);
    });
  }
  return out;
}
