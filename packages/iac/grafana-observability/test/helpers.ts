import * as fs from 'fs';
import * as path from 'path';
import { ObservabilityManifest, Target } from '../src';

export const PKG_ROOT = path.resolve(__dirname, '..');
export const GOLDEN = path.join(__dirname, 'golden');

/** Un Token de CDK en forma de string, construido en runtime (el escaner publico escanea los tests tambien). */
export const TOKEN_STRING = `$${'{'}Token[TOKEN.12]}`;

/** Infra ficticia de un proyecto `shop`: dos servicios ECS, un balanceador, una instancia RDS y un log group suelto. */
export const SHOP_TARGETS: readonly Target[] = [
  { kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp', options: { targetGroupName: 'shop-erp-dev', logGroup: '/ecs/shop-erp-dev' } },
  { kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-accounting', label: 'Accounting', options: { logGroup: '/ecs/shop-accounting-dev' } },
  { kind: 'alb', loadBalancerName: 'shop-dev' },
  { kind: 'rds-instance', instanceIdentifier: 'shop-dev-db', burstable: true },
  { kind: 'logs', label: 'Jobs', logGroups: ['/ecs/shop-jobs-dev'] },
];

export function shopManifest(over: Partial<ObservabilityManifest> = {}): ObservabilityManifest {
  return { project: 'shop', stage: 'dev', region: 'us-east-2', containerInsights: false, targets: SHOP_TARGETS, ...over };
}

/** Compara con un golden versionado. `UPDATE_GOLDEN=1` los regenera (y el diff se revisa en el PR); sin golden, falla. */
export function expectGolden(rel: string, actual: string): void {
  const file = path.join(GOLDEN, rel);
  if (process.env.UPDATE_GOLDEN === '1') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, actual, 'utf8');
    return;
  }
  if (!fs.existsSync(file)) throw new Error(`Falta el golden test/golden/${rel}. Generalo con UPDATE_GOLDEN=1 y revisa el diff.`);
  expect(actual).toBe(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'));
}
