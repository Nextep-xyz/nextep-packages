import { DEFAULT_REFRESH } from './constants';

// Navegacion entre dashboards DENTRO de Grafana (spec observability-l3-v2 §2.2, mecanismo A', medido en el spike S1). Cada dashboard lleva un link
// explicito a cada OTRO dashboard del catalogo, con la URL de kiosco ya armada: un link por tag (`type: 'dashboards'`) pierde `kiosk` y los
// `_dash.*` al saltar, y el selector de tiempo reaparece. El FE de cada proyecto solo lee la URL publicada; no construye ninguna.

/**
 * Banderas que dejan el kiosco limpio en Grafana 13.1 (spike S3 de observability-l3): sin ellas queda visible el selector de tiempo y de variables.
 * NUNCA incluye `_dash.hideLinks`: con ese flag los links de navegacion no se pintan (S1: 0 links visibles con el flag, 5 sin el).
 */
export const KIOSK_FLAGS = '_dash.hideTimePicker=true&_dash.hideVariables=true';

/** Ruta (sin origen) de un dashboard en modo kiosco: la que llevan los links. Relativa a propósito: Grafana antepone el sub-path si lo hay (S1). */
export const kioskPath = (uid: string): string => `/d/${uid}?orgId=1&kiosk&${KIOSK_FLAGS}`;

/** URL absoluta del dashboard de inicio en kiosco limpio, con el refresco por defecto: lo que se abre en la pantalla. */
export const kioskUrl = (baseUrl: string, uid: string): string => `${baseUrl}/d/${uid}?orgId=1&kiosk&refresh=${DEFAULT_REFRESH}&${KIOSK_FLAGS}`;

/** URL absoluta del dashboard de inicio SIN kiosco: Grafana con su menu y su cabecera (superficie navegable, no de pantalla). */
export const browseUrl = (baseUrl: string, uid: string): string => `${baseUrl}/d/${uid}?orgId=1`;

/** Lo que de un dashboard necesita la navegacion. */
export interface NavEntry {
  uid: string;
  title: string;
  /** Texto corto del link (`Inicio`, `Logs`, `ERP`, `ERP · logs`). */
  label: string;
}

/**
 * Links de un dashboard: uno por cada OTRO dashboard del catalogo, en el orden del catalogo. `keepTime: false` a proposito: cada dashboard abre en su
 * rango declarado; arrastrar las 3 h de `platform` a un dashboard de logs lo haria escanear 3 h de Logs Insights (cobra por GB), que es justo lo
 * que el rango corto de los logs evita (G3).
 */
export function navigationLinks(catalog: readonly NavEntry[], selfUid: string): Record<string, unknown>[] {
  return catalog
    .filter((e) => e.uid !== selfUid)
    .map((e) => ({
      asDropdown: false,
      icon: 'dashboard',
      includeVars: false,
      keepTime: false,
      tags: [],
      targetBlank: false,
      title: e.label,
      tooltip: e.title,
      type: 'link',
      url: kioskPath(e.uid),
    }));
}
