/**
 * Version de Grafana de la imagen generada. Es la UNICA fuente: el Dockerfile la toma de aqui y un gate (G10) falla si otro archivo de `src/`
 * fija una imagen `grafana/grafana:<x>`. Subirla es un cambio revisado y se sube en todos los ambientes a la vez.
 * Verificada en el spike S3 (provisioning sin `id`, `GF_*` del kiosco, `_dash.*`); no se usa `latest` jamas.
 */
export const GRAFANA_VERSION = '13.1.0';

/** `uid` fijo del datasource de CloudWatch: los dashboards lo referencian igual en todos los ambientes. */
export const DATASOURCE = { type: 'cloudwatch', uid: 'cloudwatch' } as const;

/** Grafana limita el `uid` de un dashboard a 40 caracteres. */
export const MAX_UID_LENGTH = 40;

/** Alcance del dashboard de inicio (el que abre el kiosco). */
export const PLATFORM_SCOPE = 'platform';

/** Sufijo del dashboard de logs de un alcance: los logs viven aparte porque Grafana no tiene refresco por panel (ver `render.ts`). */
export const LOGS_SUFFIX = 'logs';

/** Refresco del dashboard (kiosco). Logs Insights y GetMetricData cobran por uso: 5 min, y 1 min solo si el periodo de la query lo justifica. */
export const DEFAULT_REFRESH = '5m';
/** Refrescos que un dashboard con autorefresco puede declarar: ninguno por debajo del minimo del provider (`GF_DASHBOARDS_MIN_REFRESH_INTERVAL=1m`). */
export const ALLOWED_REFRESH = ['1m', '5m', '10m', '15m', '30m', '1h'] as const;
/** Rangos por defecto de un dashboard de logs: cortos, porque Logs Insights cobra por GB escaneado. */
export const LOGS_TIME_RANGES = ['now-15m', 'now-30m', 'now-1h'] as const;
export const DEFAULT_TIME_FROM = 'now-3h';
export const LOGS_TIME_FROM = 'now-1h';

export const SCHEMA_VERSION = 39;
