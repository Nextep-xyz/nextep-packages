import { albAnchor, expr, percentileQueries, search, timeseries } from '../../panels';
import { PanelPack } from '../../types';

const ELB = 'AWS/ApplicationELB';

/**
 * Application Load Balancer. La dimension `LoadBalancer` es `app/<nombre>/<hash>` y el hash no se conoce al sintetizar: se direcciona con
 * `SEARCH` y un termino ANCLADO `app/<nombre>/` (spike S1, 2026-12-07: el termino suelto `shop` casa por subcadena con otros balanceadores;
 * con la `/` final solo casa el propio). Nunca se escribe un nombre sin anclar.
 */
export const albPack: PanelPack<'alb'> = {
  id: 'alb',
  version: '0.1.0',
  appliesTo: 'alb',
  requires: ['AWS/ApplicationELB'],
  example: { kind: 'alb', loadBalancerName: 'shop-dev' },
  covers: { resourceType: 'AWS::ElasticLoadBalancingV2::LoadBalancer', nameProperty: 'Name', name: (t) => t.loadBalancerName },
  section(t) {
    return { kind: 'Balanceador', what: 'ALB', name: t.loadBalancerName };
  },
  iam() {
    return [{ kind: 'cloudwatch-metrics-read' }];
  },
  render(t, ctx) {
    const anchor = albAnchor(t.loadBalancerName);
    const lb = `${ELB},LoadBalancer`;
    const lbTg = `${ELB},LoadBalancer,TargetGroup`;
    const warn = t.options?.latencyWarnSeconds ?? 1;
    return [
      {
        w: 12,
        h: 8,
        requires: [ELB],
        panel: timeseries({
          title: 'Peticiones',
          targets: [expr({ refId: 'A', namespace: ELB, region: ctx.region, label: 'Peticiones', expression: `SUM(FILL(${search(lb, 'RequestCount', anchor, 'Sum', 300)}, 0))` })],
        }),
      },
      {
        w: 12,
        h: 8,
        requires: [ELB],
        panel: timeseries({
          title: 'Errores 5xx',
          targets: [
            expr({ refId: 'A', namespace: ELB, region: ctx.region, label: '5xx del balanceador', expression: `SUM(FILL(${search(lb, 'HTTPCode_ELB_5XX_Count', anchor, 'Sum', 300)}, 0))` }),
            expr({ refId: 'B', namespace: ELB, region: ctx.region, label: '5xx de los targets', expression: `SUM(FILL(${search(lb, 'HTTPCode_Target_5XX_Count', anchor, 'Sum', 300)}, 0))` }),
          ],
        }),
      },
      {
        w: 12,
        h: 8,
        requires: [ELB],
        panel: timeseries({
          title: 'Latencia p50-p99 (s)',
          unit: 's',
          warnAt: warn,
          targets: percentileQueries({ schema: lb, metricName: 'TargetResponseTime', anchor, namespace: ELB, region: ctx.region, period: 300, percentiles: [99, 90, 50] }),
        }),
      },
      {
        w: 12,
        h: 8,
        requires: [ELB],
        panel: timeseries({
          title: 'Hosts sanos y no sanos',
          targets: [
            expr({ refId: 'A', namespace: ELB, region: ctx.region, label: 'Sanos (min)', expression: `MIN(${search(lbTg, 'HealthyHostCount', anchor, 'Minimum', 60)})` }),
            expr({ refId: 'B', namespace: ELB, region: ctx.region, label: 'No sanos (max)', expression: `MAX(${search(lbTg, 'UnHealthyHostCount', anchor, 'Maximum', 60)})` }),
          ],
        }),
      },
    ];
  },
};
