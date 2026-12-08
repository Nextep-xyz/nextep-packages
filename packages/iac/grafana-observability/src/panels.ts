import { DATASOURCE } from './constants';
import { PanelBody } from './types';

// Constructores de paneles y queries de CloudWatch. Los packs los usan para no repetir JSON: una forma, un solo lugar.
// Todo es puro y determinista (sin fechas ni aleatoriedad); el orden de las claves es el de construccion.

export interface MetricQuery {
  refId: string;
  /** Id de la query para referenciarla en una expresion (`cpu_hb`). */
  id?: string;
  namespace: string;
  metricName: string;
  /** Dimensiones EXACTAS (`matchExact: true`): ningun comodin. */
  dimensions: Readonly<Record<string, string>>;
  statistic: string;
  period: number;
  region: string;
  label?: string;
  hide?: boolean;
}

export interface ExpressionQuery {
  refId: string;
  id?: string;
  /** Expresion de metric math. Si lleva `SEARCH(...)`, el termino debe estar anclado al nombre del manifiesto (G2). */
  expression: string;
  /** Namespace que lee (para el `requires` del pack y el lint). */
  namespace: string;
  region: string;
  label?: string;
  hide?: boolean;
}

export function metric(q: MetricQuery): PanelBody {
  return {
    refId: q.refId,
    datasource: DATASOURCE,
    queryMode: 'Metrics',
    // Modo explicito (Builder): sin `metricEditorMode` el frontend de Grafana no envia la query y el panel dice "No data" (lint G2).
    metricQueryType: 0,
    metricEditorMode: 0,
    namespace: q.namespace,
    metricName: q.metricName,
    dimensions: q.dimensions,
    statistic: q.statistic,
    period: String(q.period),
    region: q.region,
    matchExact: true,
    id: q.id ?? '',
    expression: '',
    label: q.label ?? '',
    ...(q.hide ? { hide: true } : {}),
  };
}

export function expr(q: ExpressionQuery): PanelBody {
  return {
    refId: q.refId,
    datasource: DATASOURCE,
    queryMode: 'Metrics',
    // Modo explicito (Code): sin `metricEditorMode` el frontend de Grafana la toma por constructor sin metrica, no la envia y el panel
    // dice "No data" (lint G2). `dimensions: {}` es la forma que el propio editor serializa para una expresion.
    metricQueryType: 0,
    metricEditorMode: 1,
    namespace: q.namespace,
    dimensions: {},
    region: q.region,
    matchExact: false,
    id: q.id ?? '',
    expression: q.expression,
    label: q.label ?? '',
    ...(q.hide ? { hide: true } : {}),
  };
}

/** `SEARCH` sobre un esquema, con el termino YA anclado (`app/<nombre>/`): el llamador pasa el ancla, nunca un nombre suelto (spike S1). */
export function search(schema: string, metricName: string, anchor: string, stat: string, period: number): string {
  return `SEARCH('{${schema}} MetricName="${metricName}" ${anchor}', '${stat}', ${period})`;
}

/** Ancla de un balanceador: la `/` final impide que `shop-dev` capture a `shop-dev-2` (spike S1: `app/<nombre>/`). */
export const albAnchor = (loadBalancerName: string): string => `app/${loadBalancerName}/`;
/** Ancla de un target group, por analogia con la del balanceador (misma tokenizacion de la dimension `TargetGroup`). */
export const targetGroupAnchor = (targetGroupName: string): string => `targetgroup/${targetGroupName}/`;

/**
 * Percentiles de una latencia sin huecos. `MAX(SEARCH(...))` no devuelve nada cuando no hay trafico, y una expresion `IF(x >= 0, x, ...)` con un
 * operando vacio deja la serie con huecos. El truco (de `capital.json`, encapsulado aqui UNA vez): atar la serie a un latido que siempre existe
 * (`heartbeat`, hidden) y devolver `0 * latido` cuando no hay dato.
 */
export function percentileQueries(args: {
  schema: string;
  metricName: string;
  anchor: string;
  namespace: string;
  region: string;
  period: number;
  percentiles: readonly number[];
  heartbeat?: MetricQuery;
}): PanelBody[] {
  const { schema, metricName, anchor, namespace, region, period, percentiles, heartbeat } = args;
  const out: PanelBody[] = [];
  let n = 0;
  const ref = (): string => String.fromCharCode(65 + n++);
  if (heartbeat) out.push(metric({ ...heartbeat, refId: ref(), hide: true }));
  for (const p of percentiles) {
    const raw = `p${p}_raw`;
    out.push(expr({ refId: ref(), id: raw, namespace, region, hide: true, expression: `MAX(${search(schema, metricName, anchor, `p${p}`, period)})` }));
    const fill = heartbeat ? `0 * ${heartbeat.id ?? 'hb'}` : '0';
    out.push(expr({ refId: ref(), id: `p${p}`, namespace, region, label: `p${p}`, expression: `IF(${raw} >= 0, ${raw}, ${fill})` }));
  }
  return out;
}

export interface TimeseriesOptions {
  title: string;
  description?: string;
  unit?: string;
  min?: number;
  max?: number;
  /** Umbral de aviso (linea roja a partir de este valor). */
  warnAt?: number;
  /** Umbral de aviso inverso (rojo POR DEBAJO de este valor: almacenamiento libre). */
  warnBelow?: number;
  stack?: boolean;
  targets: readonly PanelBody[];
}

export function timeseries(o: TimeseriesOptions): PanelBody {
  const custom = {
    lineWidth: 1,
    fillOpacity: o.stack ? 40 : 10,
    showPoints: 'never',
    spanNulls: true,
    ...(o.stack ? { stacking: { mode: 'normal', group: 'A' } } : {}),
    ...(o.warnAt !== undefined || o.warnBelow !== undefined ? { thresholdsStyle: { mode: 'line' } } : {}),
  };
  const steps =
    o.warnAt !== undefined
      ? [{ color: 'green', value: null }, { color: 'red', value: o.warnAt }]
      : o.warnBelow !== undefined
        ? [{ color: 'red', value: null }, { color: 'green', value: o.warnBelow }]
        : undefined;
  return {
    type: 'timeseries',
    title: o.title,
    ...(o.description ? { description: o.description } : {}),
    datasource: DATASOURCE,
    targets: o.targets,
    fieldConfig: {
      defaults: {
        ...(o.unit ? { unit: o.unit } : {}),
        ...(o.min !== undefined ? { min: o.min } : {}),
        ...(o.max !== undefined ? { max: o.max } : {}),
        custom,
        ...(steps ? { thresholds: { mode: 'absolute', steps } } : {}),
      },
      overrides: [],
    },
    options: { legend: { displayMode: 'list', placement: 'bottom', showLegend: true }, tooltip: { mode: 'multi', sort: 'desc' } },
  };
}

export function logsPanel(args: { title: string; logGroups: readonly string[]; region: string }): PanelBody {
  return {
    type: 'logs',
    title: args.title,
    datasource: DATASOURCE,
    targets: [
      {
        refId: 'A',
        datasource: DATASOURCE,
        queryMode: 'Logs',
        region: args.region,
        logGroups: args.logGroups.map((name) => ({ arn: '', name })),
        expression: 'fields @timestamp, @message | filter @message like /(?i)$filter/ | sort @timestamp desc | limit 200',
      },
    ],
    options: { showTime: true, wrapLogMessage: true, sortOrder: 'Descending', enableLogDetails: true },
  };
}
