import { metric, timeseries } from '../../panels';
import { PanelPack, PanelSpec } from '../../types';

const RDS = 'AWS/RDS';
const GIB = 1024 ** 3;

/**
 * Instancia RDS (no Aurora). Solo metricas BASICAS de `AWS/RDS`: Performance Insights y Enhanced Monitoring estan apagados por gate en los proyectos
 * que lo usan, asi que ningun panel depende de ellos. Dimension exacta `DBInstanceIdentifier`.
 */
export const rdsInstancePack: PanelPack<'rds-instance'> = {
  id: 'rds-instance',
  version: '0.1.0',
  appliesTo: 'rds-instance',
  requires: [RDS],
  example: { kind: 'rds-instance', instanceIdentifier: 'shop-dev-db', burstable: true },
  covers: { resourceType: 'AWS::RDS::DBInstance', nameProperty: 'DBInstanceIdentifier', name: (t) => t.instanceIdentifier },
  section(t) {
    return { kind: 'Base de datos', what: 'RDS', name: t.instanceIdentifier };
  },
  iam() {
    return [{ kind: 'cloudwatch-metrics-read' }];
  },
  render(t, ctx) {
    const base = { namespace: RDS, dimensions: { DBInstanceIdentifier: t.instanceIdentifier }, period: 300, region: ctx.region };
    const m = (metricName: string, refId: string, label: string, statistic = 'Average') => metric({ ...base, metricName, statistic, refId, label });
    const panels: PanelSpec[] = [
      {
        w: 12,
        h: 8,
        requires: [RDS],
        panel: timeseries({ title: 'CPU (%)', unit: 'percent', min: 0, max: 100, warnAt: t.options?.cpuWarnPct ?? 80, targets: [m('CPUUtilization', 'A', 'CPU')] }),
      },
    ];
    if (t.burstable) {
      // Solo las clases burstable (db.t*) tienen creditos: en otra clase el panel quedaria vacio para siempre.
      panels.push({ w: 12, h: 8, requires: [RDS], panel: timeseries({ title: 'Creditos de CPU', targets: [m('CPUCreditBalance', 'A', 'Saldo'), m('CPUCreditUsage', 'B', 'Consumo')] }) });
    }
    panels.push(
      { w: 12, h: 8, requires: [RDS], panel: timeseries({ title: 'Conexiones', targets: [m('DatabaseConnections', 'A', 'Conexiones', 'Maximum')] }) },
      { w: 12, h: 8, requires: [RDS], panel: timeseries({ title: 'Memoria libre', unit: 'bytes', targets: [m('FreeableMemory', 'A', 'Libre', 'Minimum')] }) },
      {
        w: 12,
        h: 8,
        requires: [RDS],
        panel: timeseries({ title: 'Almacenamiento libre', unit: 'bytes', warnBelow: (t.options?.freeStorageWarnGiB ?? 5) * GIB, targets: [m('FreeStorageSpace', 'A', 'Libre', 'Minimum')] }),
      },
      { w: 12, h: 8, requires: [RDS], panel: timeseries({ title: 'IOPS', targets: [m('ReadIOPS', 'A', 'Lectura'), m('WriteIOPS', 'B', 'Escritura')] }) },
      { w: 12, h: 8, requires: [RDS], panel: timeseries({ title: 'Latencia de disco (s)', unit: 's', targets: [m('ReadLatency', 'A', 'Lectura'), m('WriteLatency', 'B', 'Escritura')] }) },
    );
    return panels;
  },
};
