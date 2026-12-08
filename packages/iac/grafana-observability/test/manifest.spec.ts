import { assertValidManifest, ObservabilityManifest, renderDashboards, validateManifest } from '../src';
import { SHOP_TARGETS, shopManifest, TOKEN_STRING } from './helpers';

// G1: el manifiesto es datos validados. Cada caso en rojo nombra el campo culpable.

const problems = (over: Partial<ObservabilityManifest>): string => validateManifest(shopManifest(over)).join('\n');

describe('G1: validacion del manifiesto', () => {
  it('el manifiesto de referencia es valido', () => {
    expect(validateManifest(shopManifest())).toEqual([]);
  });

  it('un Token de CDK en un nombre falla nombrando el campo', () => {
    const targets = [{ kind: 'alb', loadBalancerName: TOKEN_STRING }, SHOP_TARGETS[3]!] as ObservabilityManifest['targets'];
    expect(problems({ targets })).toMatch(/targets\[0\]\.loadBalancerName: es un Token de CDK/);
  });

  it('un Token en el servicio y en el log group tambien', () => {
    const targets: ObservabilityManifest['targets'] = [
      { kind: 'ecs-service', cluster: 'shop-dev', service: TOKEN_STRING, options: { logGroup: TOKEN_STRING } },
      { kind: 'alb', loadBalancerName: 'shop-dev' },
    ];
    const out = problems({ targets });
    expect(out).toMatch(/targets\[0\]\.service: es un Token/);
    expect(out).toMatch(/targets\[0\]\.options\.logGroup: es un Token/);
  });

  it('un string vacio falla', () => {
    expect(problems({ project: '' })).toMatch(/project: debe ser un string no vacio/);
    expect(problems({ targets: [{ kind: 'alb', loadBalancerName: '' }] })).toMatch(/targets\[0\]\.loadBalancerName: debe ser un string no vacio/);
  });

  it('las mayusculas y los comodines fallan', () => {
    expect(problems({ stage: 'Dev' })).toMatch(/stage: "Dev" no cumple/);
    expect(problems({ targets: [{ kind: 'alb', loadBalancerName: 'Shop-Dev' }] })).toMatch(/targets\[0\]\.loadBalancerName: "Shop-Dev"/);
    expect(problems({ targets: [{ kind: 'alb', loadBalancerName: 'shop-*' }] })).toMatch(/targets\[0\]\.loadBalancerName: "shop-\*"/);
    expect(problems({ targets: [{ kind: 'logs', label: 'x', logGroups: ['/ecs/*'] }, SHOP_TARGETS[2]!] })).toMatch(/targets\[0\]\.logGroups\[0\]/);
  });

  it('la region debe tener forma de region', () => {
    expect(problems({ region: 'ohio' })).toMatch(/region: "ohio"/);
  });

  it('containerInsights es obligatorio y booleano', () => {
    expect(problems({ containerInsights: undefined as never })).toMatch(/containerInsights: debe ser boolean/);
  });

  it('sin targets, o sin balanceador ni base de datos para el dashboard de inicio, falla', () => {
    expect(problems({ targets: [] })).toMatch(/targets: debe declarar al menos un target/);
    expect(problems({ targets: [SHOP_TARGETS[0]!] })).toMatch(/al menos un target `alb` o `rds-instance`/);
  });

  it('un tipo de target desconocido falla', () => {
    expect(problems({ targets: [{ kind: 'dynamodb', table: 'x' } as never] })).toMatch(/targets\[0\]\.kind: "dynamodb" no es un tipo de target conocido/);
  });

  it('los duplicados fallan', () => {
    const dup = [SHOP_TARGETS[0]!, SHOP_TARGETS[0]!, SHOP_TARGETS[2]!];
    expect(problems({ targets: dup })).toMatch(/targets\[1\]\.service: duplicado de targets\[0\]\.service/);
  });

  it('un uid de mas de 40 caracteres falla (limite de Grafana) y nombra el servicio', () => {
    const long = 'a-very-long-service-name-that-overflows';
    const targets: ObservabilityManifest['targets'] = [{ kind: 'ecs-service', cluster: 'shop-dev', service: long }, SHOP_TARGETS[2]!];
    expect(problems({ targets })).toMatch(/targets\[0\]\.service.*tiene \d+ caracteres; Grafana admite 40/);
  });

  it('un servicio que toma un alcance reservado (platform, logs; con o sin el prefijo del proyecto) falla nombrando el campo', () => {
    for (const service of ['logs', 'shop-logs', 'platform', 'shop-platform']) {
      const targets: ObservabilityManifest['targets'] = [{ kind: 'ecs-service', cluster: 'shop-dev', service }, { kind: 'logs', label: 'x', logGroups: ['/a'] }, SHOP_TARGETS[2]!];
      expect(problems({ targets })).toMatch(/targets\[0\]\.service: el alcance .* esta reservado/);
    }
  });

  it('G23: dos servicios que dan el mismo uid (`erp` y `shop-erp`) fallan', () => {
    const targets: ObservabilityManifest['targets'] = [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp' }, { kind: 'ecs-service', cluster: 'shop-dev', service: 'erp' }, SHOP_TARGETS[2]!];
    expect(problems({ targets })).toMatch(/targets\[1\]\.service: el uid "shop-dev-erp" ya lo usa targets\[0\]\.service/);
  });

  it('G23: el uid no repite el proyecto (`shop-shop-erp` -> uid con `shop-` doble) y el prefijo se pierde UNA vez', () => {
    const targets: ObservabilityManifest['targets'] = [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-shop-erp' }, SHOP_TARGETS[2]!];
    expect(problems({ targets })).toMatch(/targets\[0\]\.service: el uid "shop-dev-shop-erp" repite el proyecto/);
  });

  it('G23: dos servicios con la misma etiqueta de navegacion (o una que choca con Inicio/Logs) fallan nombrando el campo', () => {
    const two: ObservabilityManifest['targets'] = [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp', label: 'Core' }, { kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-api', label: 'Core' }, SHOP_TARGETS[2]!];
    expect(problems({ targets: two })).toMatch(/targets\[1\]\.label: la etiqueta de navegacion "Core" ya la usa targets\[0\]\.label/);
    const home: ObservabilityManifest['targets'] = [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp', label: 'Inicio' }, SHOP_TARGETS[2]!];
    expect(problems({ targets: home })).toMatch(/la etiqueta de navegacion "Inicio" ya la usa platform/);
  });

  it('los umbrales fuera de rango fallan', () => {
    const targets: ObservabilityManifest['targets'] = [{ kind: 'alb', loadBalancerName: 'shop-dev', options: { latencyWarnSeconds: 0 } }];
    expect(problems({ targets })).toMatch(/options\.latencyWarnSeconds/);
  });

  it('renderizar un manifiesto invalido lanza con todos los problemas', () => {
    expect(() => renderDashboards(shopManifest({ stage: 'Dev', region: 'ohio' }))).toThrow(/stage: .*\n- region:/s);
    expect(() => assertValidManifest(shopManifest())).not.toThrow();
  });
});
