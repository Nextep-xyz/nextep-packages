import { logsPanel } from '../../panels';
import { PanelPack } from '../../types';

/**
 * Log groups sueltos (los que no pertenecen a un servicio ECS del manifiesto). Van al dashboard `<project>-<stage>-logs`, que NO autorefresca:
 * Logs Insights cobra por GB escaneado y Grafana no tiene refresco por panel, asi que los logs viven en su propio dashboard.
 */
export const logsPack: PanelPack<'logs'> = {
  id: 'logs',
  version: '0.1.0',
  appliesTo: 'logs',
  requires: ['Logs'],
  example: { kind: 'logs', label: 'Aplicacion', logGroups: ['/ecs/shop-erp-dev', '/ecs/shop-accounting-dev'] },
  // Un log group no es carga de trabajo que el manifiesto deba declarar (los de Lambda se crean solos): este pack no exige cobertura (G25).
  covers: null,
  section(t) {
    return { kind: 'Logs', what: t.label, name: t.logGroups.join(', ') };
  },
  iam(t) {
    return t.logGroups.map((logGroup) => ({ kind: 'logs-query' as const, logGroup }));
  },
  render(t, ctx) {
    return [{ w: 24, h: 14, dest: 'logs', requires: ['Logs'], panel: logsPanel({ title: `Logs: ${t.label} ($filter)`, logGroups: t.logGroups, region: ctx.region }) }];
  },
};
