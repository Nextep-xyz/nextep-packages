import * as fs from 'fs';
import * as path from 'path';
import { discover, discoverDirs } from '@nextep/gates';
import { AnyPack, OBSERVABILITY_METADATA_KEY, Target } from '../src';
import { coveredTypesFromPacks, declaredFromTargets, findUncovered, SynthResource, SynthTemplate } from '../src/testing';
import { PKG_ROOT, SHOP_TARGETS } from './helpers';

// G25: `findUncovered` (G12 como funcion pura). Los fixtures son synths ficticios de un proyecto `shop`; cada caso rompe algo a proposito y exige que el
// mensaje nombre stack, tipo y nombre del culpable. La derivacion de tipos desde los packs se prueba contra los packs DESCUBIERTOS POR DISCO.

const ECS = 'AWS::ECS::Service';
const ALB = 'AWS::ElasticLoadBalancingV2::LoadBalancer';
const RDS = 'AWS::RDS::DBInstance';

const tpl = (stack: string, resources: Record<string, SynthResource>): SynthTemplate => ({ stack, template: { Resources: resources } });
const synth = (): SynthTemplate[] => [
  tpl('ShopService-Dev', {
    ErpService1: { Type: ECS, Properties: { ServiceName: 'shop-erp' } },
    AccService1: { Type: ECS, Properties: { ServiceName: 'shop-accounting' } },
    ErpTaskDef: { Type: 'AWS::ECS::TaskDefinition', Properties: {} }, // un tipo que ningun pack cubre: no es sujeto
  }),
  tpl('ShopEdge-Dev', { Alb1: { Type: ALB, Properties: { Name: 'shop-dev' } } }),
  tpl('ShopData-Dev', { Db1: { Type: RDS, Properties: { DBInstanceIdentifier: 'shop-dev-db' } } }),
  // El propio Grafana lleva la marca del construct: no se observa a si mismo.
  tpl('ShopGrafana-Dev', { GrafanaService: { Type: ECS, Properties: { ServiceName: 'grafana-dev' }, Metadata: { [OBSERVABILITY_METADATA_KEY]: { version: 1 } } } }),
];
const NOW = new Date('2026-12-08T12:00:00Z');
const run = (templates: SynthTemplate[], targets: readonly Target[] = SHOP_TARGETS, exceptions: Parameters<typeof findUncovered>[2]['exceptions'] = []) => findUncovered(templates, targets, { exceptions, now: NOW });

describe('findUncovered: cobertura entre el synth y el manifiesto', () => {
  it('con todo declarado no hay problemas y encuentra sus sujetos (4: dos servicios, un ALB y una RDS; sin el Grafana marcado)', () => {
    const r = run(synth());
    expect(r.problems).toEqual([]);
    expect(r.subjects.map((s) => `${s.type} ${s.name}`).sort()).toEqual([`${ECS} shop-accounting`, `${ECS} shop-erp`, `${ALB} shop-dev`, `${RDS} shop-dev-db`]);
  });

  it('EN ROJO: un servicio del synth sin target falla nombrando stack, tipo y nombre', () => {
    const targets = SHOP_TARGETS.filter((t) => !(t.kind === 'ecs-service' && t.service === 'shop-accounting'));
    const r = run(synth(), targets);
    expect(r.problems).toEqual([`ShopService-Dev: ${ECS} shop-accounting no esta declarado en el manifiesto: declaralo como target o agregalo a las excepciones con motivo y caducidad`]);
  });

  it('EN ROJO: una RDS o un ALB sin target tambien (los tipos salen de los packs)', () => {
    const r = run(synth(), SHOP_TARGETS.filter((t) => t.kind !== 'alb' && t.kind !== 'rds-instance'));
    expect(r.problems.map((p) => p.split(' no esta declarado')[0])).toEqual([`ShopEdge-Dev: ${ALB} shop-dev`, `ShopData-Dev: ${RDS} shop-dev-db`]);
  });

  it('EN ROJO: un target fantasma (el manifiesto lo declara pero ningun stack lo crea con ese nombre) falla', () => {
    const r = run(synth(), [...SHOP_TARGETS, { kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-fantasma' }]);
    expect(r.problems).toEqual([`${ECS} shop-fantasma: el manifiesto lo declara pero ningun stack lo crea con ese nombre fisico`]);
  });

  it('EN ROJO: un nombre escrito a mano que diverge del synth falla por los dos lados', () => {
    const r = run(synth(), SHOP_TARGETS.map((t) => (t.kind === 'alb' ? { ...t, loadBalancerName: 'shop-prod' } : t)));
    expect(r.problems.join('\n')).toMatch(/ShopEdge-Dev: .*LoadBalancer shop-dev no esta declarado/);
    expect(r.problems.join('\n')).toMatch(/LoadBalancer shop-prod: el manifiesto lo declara pero ningun stack lo crea/);
  });

  it('EN ROJO: cero sujetos falla (un gate sin sujetos pasa en verde sin probar nada)', () => {
    expect(run([]).problems.join('\n')).toMatch(/no encontro ningun recurso cubierto .* un gate sin sujetos pasa en verde sin probar nada/);
    expect(run([tpl('S', { T: { Type: 'AWS::ECS::TaskDefinition' } })], []).problems.join('\n')).toMatch(/no encontro ningun recurso cubierto/);
  });

  it('un recurso sin nombre fisico se identifica por su id logico y pide un nombre (nunca casa con un target)', () => {
    const t = tpl('ShopService-Dev', { ErpService1: { Type: ECS, Properties: { ServiceName: { Ref: 'Algo' } } } });
    const r = run([t, ...synth().slice(1)], SHOP_TARGETS);
    expect(r.subjects.find((s) => s.id === 'ErpService1')).toMatchObject({ name: 'ErpService1', logicalOnly: true });
    expect(r.problems.join('\n')).toMatch(/ShopService-Dev: AWS::ECS::Service ErpService1 no esta declarado en el manifiesto \(no tiene nombre fisico en `ServiceName`/);
  });

  it('acepta la forma de cdk.assertions (`stackName`) y la del motor de guardrails (`stack`)', () => {
    const a = synth().map(({ stack, template }) => ({ stackName: stack, template }));
    expect(run(a).problems).toEqual([]);
  });

  describe('excepciones: con motivo, vigentes y sin entradas obsoletas', () => {
    const ok = { type: ECS, name: 'shop-accounting', reason: 'servicio en migracion hasta enero', expires: '2027-01-31' };
    const without = SHOP_TARGETS.filter((t) => !(t.kind === 'ecs-service' && t.service === 'shop-accounting'));

    it('una excepcion vigente cubre al recurso', () => {
      expect(run(synth(), without, [ok]).problems).toEqual([]);
    });

    it('EN ROJO: una excepcion obsoleta (el recurso ya esta declarado, o ya no existe) falla y la nombra', () => {
      expect(run(synth(), SHOP_TARGETS, [ok]).problems).toEqual([`excepcion ${ECS} shop-accounting: obsoleta, el manifiesto ya declara ese recurso; borrala`]);
      expect(run(synth(), SHOP_TARGETS, [{ ...ok, name: 'shop-viejo' }]).problems).toEqual([`excepcion ${ECS} shop-viejo: obsoleta, ningun stack crea ese recurso; borrala`]);
    });

    it('EN ROJO: vencida, sin motivo o con una fecha rota falla', () => {
      expect(run(synth(), without, [{ ...ok, expires: '2026-12-07' }]).problems.join('\n')).toMatch(/vencio el 2026-12-07/);
      expect(run(synth(), without, [{ ...ok, reason: 'x' }]).problems.join('\n')).toMatch(/falta el motivo/);
      expect(run(synth(), without, [{ ...ok, expires: 'pronto' }]).problems.join('\n')).toMatch(/"expires" debe ser YYYY-MM-DD/);
    });
  });

  describe('Lambdas: maquinaria de CDK (helper) vs carga de trabajo, por estructura', () => {
    const LAMBDA = 'AWS::Lambda::Function';
    const covers = [{ resourceType: LAMBDA, nameProperty: 'FunctionName' }];
    const lambdas = (): SynthTemplate[] => [
      tpl('ShopApi-Dev', {
        UserFn: { Type: LAMBDA, Properties: { FunctionName: 'Shop-Core-orders-dev' } },
        ProviderFn: { Type: LAMBDA, Properties: {} }, // lo invoca un custom resource: helper
        Custom1: { Type: 'Custom::Thing', Properties: { ServiceToken: { 'Fn::GetAtt': ['ProviderFn', 'Arn'] } } },
        CustomS3AutoDeleteObjectsCustomResourceProviderHandler9D90184F: { Type: LAMBDA, Properties: {} }, // singleton de CDK
        LogRetentionaae0aa3c5b4d4f87b02d85b201efdd8a: { Type: LAMBDA, Properties: {} },
      }),
    ];
    it('solo la Lambda de usuario es sujeto; EN ROJO sin target falla nombrandola', () => {
      const r = findUncovered(lambdas(), [], { exceptions: [], covers, now: NOW });
      expect(r.subjects.map((s) => s.name)).toEqual(['Shop-Core-orders-dev']);
      expect(r.problems).toEqual([`ShopApi-Dev: ${LAMBDA} Shop-Core-orders-dev no esta declarado en el manifiesto: declaralo como target o agregalo a las excepciones con motivo y caducidad`]);
    });
    it('`excludeHelpers` del proyecto se suma al default', () => {
      const r = findUncovered(lambdas(), [], { exceptions: [], covers, now: NOW, excludeHelpers: (s) => s.name.startsWith('Shop-Core-') });
      expect(r.subjects).toEqual([]);
      expect(r.problems.join('\n')).toMatch(/no encontro ningun recurso cubierto/); // y sin sujetos sigue fallando
    });
  });
});

describe('G25: los tipos vigilados SALEN DE LOS PACKS descubiertos por disco (agregar un pack extiende G12 sin editar un test)', () => {
  const packDirs = discoverDirs(['src/packs/*/index.ts'], { cwd: PKG_ROOT, min: 4 });
  const isPack = (v: unknown): v is AnyPack => typeof v === 'object' && v !== null && 'appliesTo' in v && 'covers' in v;
  const onDisk = packDirs.map((dir) => Object.values(require(path.join(PKG_ROOT, dir, 'index.ts')) as Record<string, unknown>).find(isPack)).filter((p): p is AnyPack => p !== undefined);

  it('los tipos de coveredTypesFromPacks() son exactamente los `covers` de los packs que hay en disco', () => {
    const fromDisk = onDisk.flatMap((p) => (p.covers ? [`${p.covers.resourceType}/${p.covers.nameProperty}`] : [])).sort();
    expect(fromDisk.length).toBeGreaterThan(0);
    expect(coveredTypesFromPacks().map((c) => `${c.resourceType}/${c.nameProperty}`).sort()).toEqual(fromDisk);
  });

  it('un synth con UN recurso de cada tipo cubierto, sin ningun target, da un problema por tipo; declarando los ejemplos de los packs, ninguno', () => {
    const covering = onDisk.filter((p) => p.covers);
    const resources = Object.fromEntries(covering.map((p, i) => [`R${i}`, { Type: p.covers!.resourceType, Properties: { [p.covers!.nameProperty]: (p.covers as { name(t: unknown): string }).name(p.example) } }]));
    const bare = findUncovered([tpl('S', resources)], [], { exceptions: [], now: NOW });
    expect(bare.subjects).toHaveLength(covering.length);
    expect(bare.problems.filter((p) => p.includes('no esta declarado'))).toHaveLength(covering.length);
    expect(findUncovered([tpl('S', resources)], covering.map((p) => p.example as Target), { exceptions: [], now: NOW }).problems).toEqual([]);
  });

  it('declaredFromTargets ignora los targets cuyo pack no cubre nada (logs)', () => {
    expect(declaredFromTargets([{ kind: 'logs', label: 'x', logGroups: ['/a'] }])).toEqual([]);
    expect(declaredFromTargets(SHOP_TARGETS).map((d) => d.name).sort()).toEqual(['shop-accounting', 'shop-dev', 'shop-dev-db', 'shop-erp']);
  });
});

describe('/testing: sin CDK ni Jest, y exportado por el paquete', () => {
  it('ningun archivo de src/testing importa aws-cdk-lib, constructs ni jest (el proyecto lo usa en cualquier suite)', () => {
    const files = discover(['src/testing/*.ts'], { cwd: PKG_ROOT, min: 2 });
    const offenders = files.filter((f) => /from '(aws-cdk-lib|constructs|@jest|jest)[^']*'/.test(fs.readFileSync(path.join(PKG_ROOT, f), 'utf8')));
    expect(offenders.map((f) => `${f}: importa CDK o Jest; /testing es una funcion pura`).join('\n')).toBe('');
  });

  it('package.json exporta ./testing (y la ruta de tipos para resoluciones antiguas) apuntando a lo que compila src/testing', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')) as { exports: Record<string, { types: string; default: string }>; typesVersions: Record<string, Record<string, string[]>> };
    expect(pkg.exports['./testing']).toEqual({ types: './dist/testing/index.d.ts', default: './dist/testing/index.js' });
    expect(pkg.typesVersions['*']?.testing).toEqual(['dist/testing/index.d.ts']);
    expect(fs.existsSync(path.join(PKG_ROOT, 'src/testing/index.ts'))).toBe(true);
  });
});
