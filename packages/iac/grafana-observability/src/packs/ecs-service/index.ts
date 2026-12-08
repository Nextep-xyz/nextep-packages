import { logsPanel, metric, percentileQueries, expr, search, targetGroupAnchor, timeseries } from '../../panels';
import { PanelPack, PanelSpec } from '../../types';

const ELB = 'AWS/ApplicationELB';

/**
 * Servicio ECS Fargate. Dimensiones EXACTAS (`ClusterName`, `ServiceName`): sin `SEARCH` ni comodines. Los paneles por servicio que pasan por el
 * balanceador (latencia, 5xx) exigen `options.targetGroupName` fisico; sin el se omiten (el nombre autogenerado lleva un hash, spike S1).
 */
export const ecsServicePack: PanelPack<'ecs-service'> = {
  id: 'ecs-service',
  version: '0.1.0',
  appliesTo: 'ecs-service',
  requires: ['AWS/ECS', 'ECS/ContainerInsights', 'AWS/ApplicationELB', 'Logs'],
  example: {
    kind: 'ecs-service',
    cluster: 'shop-dev',
    service: 'shop-erp',
    options: { targetGroupName: 'shop-erp-dev', logGroup: '/ecs/shop-erp-dev' },
  },
  covers: { resourceType: 'AWS::ECS::Service', nameProperty: 'ServiceName', name: (t) => t.service },
  section(t, dest) {
    return dest === 'logs' ? { kind: 'Logs', name: t.options?.logGroup ?? t.service } : { kind: 'Contenedor', what: 'ECS Fargate', name: t.service };
  },
  iam(t) {
    return [{ kind: 'cloudwatch-metrics-read' }, ...(t.options?.logGroup ? ([{ kind: 'logs-query', logGroup: t.options.logGroup }] as const) : [])];
  },
  render(t, ctx) {
    const dims = { ClusterName: t.cluster, ServiceName: t.service };
    const cpu = { namespace: 'AWS/ECS', metricName: 'CPUUtilization', dimensions: dims, statistic: 'Average', period: 300, region: ctx.region };
    const panels: PanelSpec[] = [
      {
        w: 12,
        h: 8,
        requires: ['AWS/ECS'],
        panel: timeseries({
          title: 'CPU (%)',
          unit: 'percent',
          min: 0,
          max: 100,
          warnAt: t.options?.cpuWarnPct ?? 80,
          targets: [metric({ ...cpu, refId: 'A', label: 'CPU' })],
        }),
      },
      {
        w: 12,
        h: 8,
        requires: ['AWS/ECS'],
        panel: timeseries({
          title: 'Memoria (%)',
          unit: 'percent',
          min: 0,
          max: 100,
          warnAt: t.options?.memoryWarnPct ?? 80,
          targets: [metric({ ...cpu, metricName: 'MemoryUtilization', refId: 'A', label: 'Memoria' })],
        }),
      },
      {
        // Container Insights cobra por metrica custom: este panel solo existe donde el cluster lo tiene encendido (G11).
        w: 12,
        h: 8,
        requires: ['ECS/ContainerInsights'],
        panel: timeseries({
          title: 'Tareas: corriendo vs deseadas',
          targets: [
            metric({ ...cpu, namespace: 'ECS/ContainerInsights', metricName: 'RunningTaskCount', statistic: 'Maximum', period: 60, refId: 'A', label: 'Corriendo' }),
            metric({ ...cpu, namespace: 'ECS/ContainerInsights', metricName: 'DesiredTaskCount', statistic: 'Maximum', period: 60, refId: 'B', label: 'Deseadas' }),
          ],
        }),
      },
    ];

    const tg = t.options?.targetGroupName;
    if (tg) {
      const anchor = targetGroupAnchor(tg);
      const schema = `${ELB},LoadBalancer,TargetGroup`;
      panels.push(
        {
          w: 12,
          h: 8,
          requires: ['AWS/ApplicationELB', 'AWS/ECS'],
          panel: timeseries({
            title: 'Latencia p50-p99 (s)',
            unit: 's',
            targets: percentileQueries({
              schema,
              metricName: 'TargetResponseTime',
              anchor,
              namespace: ELB,
              region: ctx.region,
              period: 300,
              percentiles: [99, 95, 90, 75, 50],
              heartbeat: { ...cpu, id: 'cpu_hb', refId: 'hb', label: 'cpu' },
            }),
          }),
        },
        {
          w: 12,
          h: 8,
          requires: ['AWS/ApplicationELB'],
          panel: timeseries({
            title: 'Peticiones y 5xx del servicio',
            stack: false,
            targets: [
              expr({ refId: 'A', namespace: ELB, region: ctx.region, label: 'Peticiones', expression: `SUM(FILL(${search(schema, 'RequestCount', anchor, 'Sum', 300)}, 0))` }),
              expr({ refId: 'B', namespace: ELB, region: ctx.region, label: '5xx', expression: `SUM(FILL(${search(schema, 'HTTPCode_Target_5XX_Count', anchor, 'Sum', 300)}, 0))` }),
            ],
          }),
        },
      );
    }

    if (t.options?.logGroup) {
      panels.push({
        w: 24,
        h: 14,
        dest: 'logs',
        requires: ['Logs'],
        panel: logsPanel({ title: `Logs de ${t.label ?? t.service} ($filter)`, logGroups: [t.options.logGroup], region: ctx.region }),
      });
    }
    return panels;
  },
};
