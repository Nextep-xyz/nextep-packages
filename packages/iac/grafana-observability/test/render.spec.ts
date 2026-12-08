import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { dashboardUid, GRAFANA_VERSION, iamNeeds, renderDashboards, renderImage, writeImageDir } from '../src';
import { expectGolden, shopManifest } from './helpers';

describe('renderDashboards', () => {
  it('es determinista: dos renders del mismo manifiesto dan los mismos bytes (G14)', () => {
    const a = renderDashboards(shopManifest({ containerInsights: true }));
    const b = renderDashboards(shopManifest({ containerInsights: true }));
    expect([...a.dashboards]).toEqual([...b.dashboards]);
    expect(a.requiredTelemetry).toEqual(b.requiredTelemetry);
  });

  it('no depende del orden de las claves del manifiesto de entrada ni muta la entrada', () => {
    const m = shopManifest();
    const before = JSON.stringify(m);
    renderDashboards(m);
    expect(JSON.stringify(m)).toBe(before);
  });

  it('genera un dashboard por alcance, con uid <project>-<stage>-<alcance>, y los logs aparte', () => {
    const r = renderDashboards(shopManifest({ containerInsights: true }));
    expect([...r.dashboards.keys()]).toEqual([
      'dashboards/shop-dev-platform.json',
      'dashboards/shop-dev-erp.json',
      'dashboards/shop-dev-erp-logs.json',
      'dashboards/shop-dev-accounting.json',
      'dashboards/shop-dev-accounting-logs.json',
      'dashboards/shop-dev-logs.json',
    ]);
    expect(r.platformUid).toBe('shop-dev-platform');
    expect(r.platformUid).toBe(dashboardUid({ project: 'shop', stage: 'dev' }, 'platform'));
  });

  it('el uid de cada archivo coincide con su nombre y los paneles llevan ids 1..n', () => {
    for (const [file, json] of renderDashboards(shopManifest()).dashboards) {
      const d = JSON.parse(json);
      expect(file).toBe(`dashboards/${d.uid}.json`);
      expect(d.panels.map((p: { id: number }) => p.id)).toEqual(d.panels.map((_: unknown, i: number) => i + 1));
    }
  });

  it('el dashboard principal refresca cada 5 min; los de logs no refrescan y tienen rango corto', () => {
    for (const [file, json] of renderDashboards(shopManifest()).dashboards) {
      const d = JSON.parse(json);
      if (file.endsWith('-logs.json')) {
        expect(d.refresh).toBe('');
        expect(d.time.from).toBe('now-1h');
        expect(d.templating.list.map((v: { name: string }) => v.name)).toEqual(['filter']);
      } else {
        expect(d.refresh).toBe('5m');
        expect(d.templating.list).toEqual([]);
      }
    }
  });

  it('el description lista pack@version de cada pack usado', () => {
    const d = JSON.parse(renderDashboards(shopManifest()).dashboards.get('dashboards/shop-dev-platform.json') as string);
    expect(d.description).toBe('Generado por @nextep/grafana-observability. Packs: alb@0.1.0, rds-instance@0.1.0');
  });

  it('sin targetGroupName el servicio omite latencia y 5xx; sin logGroup no hay dashboard de logs', () => {
    const r = renderDashboards(shopManifest());
    const acc = JSON.parse(r.dashboards.get('dashboards/shop-dev-accounting.json') as string);
    expect(acc.panels.map((p: { title: string }) => p.title)).toEqual(['Contenedor · ECS Fargate shop-accounting', 'CPU (%)', 'Memoria (%)']);
    const only = renderDashboards(shopManifest({ targets: [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp' }, { kind: 'alb', loadBalancerName: 'shop-dev' }] }));
    expect([...only.dashboards.keys()].some((k) => k.endsWith('erp-logs.json'))).toBe(false);
  });

  it('burstable agrega los creditos de CPU y solo entonces', () => {
    const titles = (burstable: boolean): string[] => {
      const m = shopManifest({ targets: [{ kind: 'rds-instance', instanceIdentifier: 'shop-dev-db', burstable }] });
      return JSON.parse(renderDashboards(m).dashboards.get('dashboards/shop-dev-platform.json') as string).panels.map((p: { title: string }) => p.title);
    };
    expect(titles(true)).toContain('Creditos de CPU');
    expect(titles(false)).not.toContain('Creditos de CPU');
  });

  it('golden del manifiesto completo (Container Insights apagado y encendido): un cambio de pack es un diff revisado', () => {
    for (const [name, ci] of [['shop-dev-ci-off', false], ['shop-dev-ci-on', true]] as const) {
      const r = renderDashboards(shopManifest({ containerInsights: ci }));
      for (const [file, json] of r.dashboards) expectGolden(`render/${name}/${path.posix.basename(file)}`, json);
    }
  });

  it('el golden no deja dashboards huerfanos en disco', () => {
    for (const [name, ci] of [['shop-dev-ci-off', false], ['shop-dev-ci-on', true]] as const) {
      const expected = [...renderDashboards(shopManifest({ containerInsights: ci })).dashboards.keys()].map((f) => path.posix.basename(f)).sort();
      const onDisk = fs.readdirSync(path.join(__dirname, 'golden', 'render', name)).sort();
      expect(onDisk).toEqual(expected);
    }
  });
});

describe('iamNeeds', () => {
  it('se deriva de los packs usados, sin duplicados: una lectura de metricas y una consulta por log group del manifiesto', () => {
    expect(iamNeeds(shopManifest())).toEqual([
      { kind: 'cloudwatch-metrics-read' },
      { kind: 'logs-query', logGroup: '/ecs/shop-accounting-dev' },
      { kind: 'logs-query', logGroup: '/ecs/shop-erp-dev' },
      { kind: 'logs-query', logGroup: '/ecs/shop-jobs-dev' },
    ]);
  });

  it('sin targets de logs no hay permisos de logs (nada que ningun pack use)', () => {
    const m = shopManifest({ targets: [{ kind: 'alb', loadBalancerName: 'shop-dev' }] });
    expect(iamNeeds(m)).toEqual([{ kind: 'cloudwatch-metrics-read' }]);
  });
});

describe('contexto de build de la imagen', () => {
  const files = renderImage(shopManifest());

  it('lleva Dockerfile, datasource, provider y los dashboards, en orden estable', () => {
    expect([...files.keys()].slice(0, 3)).toEqual(['Dockerfile', 'provisioning/datasources/cloudwatch.yaml', 'provisioning/dashboards/provider.yaml']);
    expect([...files.keys()].filter((k) => k.startsWith('dashboards/')).length).toBe(6);
  });

  it('el Dockerfile es estatico: sin sed, sin build args, con la version de la constante', () => {
    const df = files.get('Dockerfile') as string;
    expect(df).toContain(`FROM grafana/grafana:${GRAFANA_VERSION}`);
    expect(df).not.toMatch(/\bsed\b|\bARG\b|__STAGE__/);
    expectGolden('image/Dockerfile', df);
  });

  it('el datasource usa las credenciales del Task Role y la region del manifiesto (sin llaves)', () => {
    const ds = files.get('provisioning/datasources/cloudwatch.yaml') as string;
    expect(ds).toMatch(/authType: default/);
    expect(ds).toMatch(/defaultRegion: us-east-2/);
    expect(ds).not.toMatch(/accessKey|secretKey|AKIA/i);
    expectGolden('image/cloudwatch.yaml', ds);
    expectGolden('image/provider.yaml', files.get('provisioning/dashboards/provider.yaml') as string);
  });

  it('writeImageDir escribe el contexto y borra dashboards huerfanos de un render anterior', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-image-'));
    try {
      fs.mkdirSync(path.join(dir, 'dashboards'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'dashboards', 'viejo.json'), '{}');
      writeImageDir(shopManifest(), dir);
      expect(fs.existsSync(path.join(dir, 'dashboards', 'viejo.json'))).toBe(false);
      expect(fs.readFileSync(path.join(dir, 'Dockerfile'), 'utf8')).toBe(files.get('Dockerfile'));
      expect(fs.readdirSync(path.join(dir, 'dashboards')).length).toBe(6);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
