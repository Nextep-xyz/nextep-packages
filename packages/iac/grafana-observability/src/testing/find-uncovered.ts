import { OBSERVABILITY_METADATA_KEY } from '../constants';
import { PACKS } from '../packs';
import { AnyPack, Target } from '../types';

// G12 como funcion PURA (spec observability-l3-v2 §2.6, D7): cobertura entre lo que SINTETIZA el proyecto y lo que su manifiesto DECLARA.
// Sin Jest, sin CDK y sin red: recibe los templates ya sintetizados y los targets. El conjunto de tipos de recurso que vigila NO es una lista de este
// archivo: sale del `covers` de cada pack del catalogo (que el gate G18 cruza contra el disco), asi que un pack nuevo extiende G12 en todos los
// proyectos sin que nadie edite un test. Extraida de la copia que vivia en un proyecto, SIN cambiar su semantica:
//   - un recurso sin nombre fisico se identifica por su id logico (y por tanto nunca casa con un target: hay que ponerle nombre);
//   - las excepciones se declaran DOS veces (aqui, por el llamador, y en una lista con motivo); una obsoleta o vencida falla;
//   - un gate que no encuentra sujetos no prueba nada: cero sujetos es un problema, no un verde.

export interface SynthResource {
  Type: string;
  Properties?: Record<string, unknown>;
  Metadata?: Record<string, unknown>;
}

/** Un stack sintetizado. Acepta la forma de `loadTemplatesFromDir` de `@nextep/cdk-guardrails` (`stack`) y la de `cdk.assertions` (`stackName`). */
export interface SynthTemplate {
  stack?: string;
  stackName?: string;
  template: { Resources?: Record<string, SynthResource> };
}

export interface Subject {
  stack: string;
  /** Id logico del recurso en el template. */
  id: string;
  type: string;
  /** Nombre fisico; si el recurso no lo tiene (o es un Token), el id logico. */
  name: string;
  /** `true` si `name` es el id logico porque el recurso no tiene nombre fisico. */
  logicalOnly: boolean;
}

/** Excepcion vigente a la cobertura: declarada en codigo (y, ademas, en una lista con motivo que el proyecto cruza). */
export interface CoverageException {
  type: string;
  /** Nombre fisico (o id logico, si el recurso no tiene nombre) que el gate descubre. */
  name: string;
  reason: string;
  /** `YYYY-MM-DD`: una excepcion vencida hace fallar el gate. */
  expires: string;
}

export interface CoveredType {
  resourceType: string;
  nameProperty: string;
}

export interface FindUncoveredOptions {
  exceptions: readonly CoverageException[];
  /** Ademas del default (las Lambdas que son maquinaria de CDK, por estructura): recursos que NO son carga de trabajo. */
  excludeHelpers?: (subject: Subject, resource: SynthResource) => boolean;
  /** Tipos a vigilar en lugar de los que declaran los packs: para un test del helper o un tipo que aun no tiene pack. Por defecto, los de los packs. */
  covers?: readonly CoveredType[];
  /** Reloj inyectable para la caducidad de las excepciones. */
  now?: Date;
}

export interface FindUncoveredResult {
  /** Todo lo que el synth crea y los packs cubren (sin helpers ni el propio Grafana). Util para aserciones propias del proyecto. */
  subjects: Subject[];
  /** Cada problema nombra stack, tipo y nombre del culpable. Vacio = cobertura completa. */
  problems: string[];
}

const stackOf = (t: SynthTemplate): string => t.stack ?? t.stackName ?? '(stack sin nombre)';
const LAMBDA = 'AWS::Lambda::Function';

/** Tipos de recurso que vigilan los packs del catalogo; dos packs que cubren el mismo tipo con distinta propiedad de nombre es un defecto del catalogo. */
export function coveredTypesFromPacks(packs: readonly AnyPack[] = PACKS): CoveredType[] {
  const byType = new Map<string, CoveredType>();
  for (const p of packs) {
    if (!p.covers) continue;
    const { resourceType, nameProperty } = p.covers;
    const prev = byType.get(resourceType);
    if (prev && prev.nameProperty !== nameProperty) throw new Error(`Los packs cubren ${resourceType} con propiedades de nombre distintas (${prev.nameProperty} y ${nameProperty})`);
    byType.set(resourceType, { resourceType, nameProperty });
  }
  return [...byType.values()];
}

/** Lo que el manifiesto nombra, con el tipo de recurso del synth que debe existir. */
export function declaredFromTargets(targets: readonly Target[]): { type: string; name: string }[] {
  const out: { type: string; name: string }[] = [];
  for (const t of targets) {
    const pack = PACKS.find((p) => p.appliesTo === t.kind) as { covers: { resourceType: string; name(t: unknown): string } | null } | undefined;
    if (pack?.covers) out.push({ type: pack.covers.resourceType, name: pack.covers.name(t) });
  }
  return out;
}

/**
 * Una Lambda es «helper» si la invoca un custom resource (directo o via el framework de providers) o es un singleton de CDK: no es carga de trabajo.
 * Por estructura del template, no por nombre de proyecto.
 */
function helperLambdaKeys(templates: readonly SynthTemplate[]): Set<string> {
  const helpers = new Set<string>();
  for (const t of templates) {
    const stack = stackOf(t);
    const resources = Object.entries(t.template.Resources ?? {});
    const refs = (value: unknown): string[] => [...JSON.stringify(value ?? '').matchAll(/"Fn::GetAtt":\["([^"]+)","Arn"\]/g)].map((m) => `${stack}/${m[1]}`);
    for (const [, r] of resources) {
      if (r.Type.startsWith('Custom::') || r.Type === 'AWS::CloudFormation::CustomResource') refs(r.Properties?.ServiceToken).forEach((x) => helpers.add(x));
      if (r.Type === LAMBDA) refs(r.Properties?.Environment).forEach((x) => helpers.add(x)); // provider framework -> su handler de usuario
    }
    for (const [id, r] of resources) {
      if (r.Type === LAMBDA && /^(Custom[A-Za-z0-9]*CustomResourceProviderHandler|AWS[0-9a-f]{32}|LogRetention)/.test(id)) helpers.add(`${stack}/${id}`);
    }
  }
  return helpers;
}

export function findUncovered(templates: readonly SynthTemplate[], targets: readonly Target[], opts: FindUncoveredOptions): FindUncoveredResult {
  const covers = opts.covers ?? coveredTypesFromPacks();
  const nameProp = new Map(covers.map((c) => [c.resourceType, c.nameProperty]));
  const helpers = helperLambdaKeys(templates);
  const problems: string[] = [];

  const subjects: Subject[] = [];
  for (const t of templates) {
    const stack = stackOf(t);
    for (const [id, res] of Object.entries(t.template.Resources ?? {})) {
      const prop = nameProp.get(res.Type);
      if (prop === undefined) continue;
      if (res.Metadata?.[OBSERVABILITY_METADATA_KEY] !== undefined) continue; // el propio Grafana: marcado por el construct, no se observa a si mismo
      if (res.Type === LAMBDA && helpers.has(`${stack}/${id}`)) continue;
      const physical = res.Properties?.[prop];
      const subject: Subject = typeof physical === 'string' ? { stack, id, type: res.Type, name: physical, logicalOnly: false } : { stack, id, type: res.Type, name: id, logicalOnly: true };
      if (opts.excludeHelpers?.(subject, res)) continue;
      subjects.push(subject);
    }
  }

  if (subjects.length === 0) {
    problems.push(
      `el descubrimiento no encontro ningun recurso cubierto (${covers.map((c) => c.resourceType).join(', ') || 'ningun tipo'}) en ${templates.length} template(s): un gate sin sujetos pasa en verde sin probar nada`,
    );
  }

  const declared = declaredFromTargets(targets);
  const isDeclared = (type: string, name: string): boolean => declared.some((d) => d.type === type && d.name === name);
  const isExcepted = (s: Subject): boolean => opts.exceptions.some((e) => e.type === s.type && e.name === s.name);

  // (a) todo recurso cubierto del synth esta declarado (o excepcionado).
  for (const s of subjects) {
    if (isDeclared(s.type, s.name) || isExcepted(s)) continue;
    const hint = s.logicalOnly ? ` (no tiene nombre fisico en \`${nameProp.get(s.type)}\`: fijalo para poder declararlo; se identifico por su id logico)` : '';
    problems.push(`${s.stack}: ${s.type} ${s.name} no esta declarado en el manifiesto${hint}: declaralo como target o agregalo a las excepciones con motivo y caducidad`);
  }

  // (b) todo lo que el manifiesto nombra existe en el synth con ESE nombre fisico (sin targets fantasma).
  for (const d of declared) {
    if (!subjects.some((s) => s.type === d.type && s.name === d.name)) problems.push(`${d.type} ${d.name}: el manifiesto lo declara pero ningun stack lo crea con ese nombre fisico`);
  }

  // (c) las excepciones: con motivo, vigentes y sin entradas obsoletas.
  const now = opts.now ?? new Date();
  for (const e of opts.exceptions) {
    const at = `excepcion ${e.type} ${e.name}`;
    if (typeof e.reason !== 'string' || e.reason.trim().length <= 10) problems.push(`${at}: falta el motivo (mas de 10 caracteres)`);
    const expires = /^\d{4}-\d{2}-\d{2}$/.test(e.expires ?? '') ? new Date(`${e.expires}T23:59:59Z`).getTime() : Number.NaN;
    if (Number.isNaN(expires)) problems.push(`${at}: "expires" debe ser YYYY-MM-DD (es ${JSON.stringify(e.expires)})`);
    else if (expires <= now.getTime()) problems.push(`${at}: vencio el ${e.expires}; renuevala con motivo o declara el recurso`);
    if (!subjects.some((s) => s.type === e.type && s.name === e.name)) problems.push(`${at}: obsoleta, ningun stack crea ese recurso; borrala`);
    else if (isDeclared(e.type, e.name)) problems.push(`${at}: obsoleta, el manifiesto ya declara ese recurso; borrala`);
  }

  return { subjects, problems };
}
