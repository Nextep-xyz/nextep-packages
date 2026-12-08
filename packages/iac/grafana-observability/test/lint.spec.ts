import { lintDashboard, lintDockerfile, lintProvider, renderDashboards } from '../src';
import { shopManifest } from './helpers';

// Los gates de packs.spec.ts son verdes sobre los packs reales; aqui se prueba que SON ROJOS cuando algo se rompe (un gate que nunca falla no prueba
// nada). Cada caso parte de un dashboard real renderizado, lo rompe a proposito y exige que el mensaje nombre el archivo culpable.

const m = shopManifest({ containerInsights: true });
const rendered = renderDashboards(m).dashboards;
const get = (uid: string): Record<string, any> => JSON.parse(rendered.get(`dashboards/shop-dev-${uid}.json`) as string);
const FILE = 'dashboards/culpable.json';
const lint = (d: unknown): string => lintDashboard(JSON.stringify(d), m, FILE).join('\n');

/** Primer panel con queries (el primero de un dashboard es un `row` de seccion, G21). */
function firstQueried(d: Record<string, any>): Record<string, any> {
  const p = d.panels.find((x: Record<string, any>) => Array.isArray(x.targets));
  if (!p) throw new Error('el dashboard de prueba no tiene paneles con queries');
  return p;
}

/** Primera query con `SEARCH` del dashboard dado. */
function searchTarget(d: Record<string, any>): Record<string, any> {
  for (const p of d.panels) for (const t of p.targets ?? []) if (String(t.expression).includes('SEARCH(')) return t;
  throw new Error('el dashboard de prueba no tiene SEARCH');
}

describe('G2 en rojo', () => {
  it('un SEARCH con el nombre SUELTO (sin anclar) falla nombrando el archivo', () => {
    const d = get('platform');
    const t = searchTarget(d);
    t.expression = t.expression.replace('app/shop-dev/', 'shop-dev');
    expect(lint(d)).toMatch(/dashboards\/culpable\.json: panel .* SEARCH sin un termino anclado del manifiesto/);
  });

  it('un SEARCH de OTRO balanceador (nombre que no esta en el manifiesto) falla', () => {
    const d = get('platform');
    const t = searchTarget(d);
    t.expression = t.expression.replace('app/shop-dev/', 'app/other-lb/');
    expect(lint(d)).toMatch(/SEARCH sin un termino anclado/);
  });

  it('un marcador __STAGE__ sin resolver falla', () => {
    const d = get('platform');
    d.title = 'Shop __STAGE__';
    expect(lint(d)).toMatch(/culpable\.json: queda un marcador sin resolver \(__STAGE__\)/);
  });

  it('una dimension que no es del manifiesto, o sin matchExact, o un comodin, falla', () => {
    const d = get('erp');
    const t = firstQueried(d).targets[0];
    t.dimensions.ServiceName = 'otro-servicio';
    expect(lint(d)).toMatch(/dimension ServiceName="otro-servicio" no es un nombre exacto del manifiesto/);
    t.dimensions.ServiceName = '*';
    expect(lint(d)).toMatch(/ServiceName="\*"/);
    t.dimensions.ServiceName = 'shop-erp';
    t.matchExact = false;
    expect(lint(d)).toMatch(/"matchExact" debe ser true/);
    t.matchExact = true;
    t.dimensions = {};
    expect(lint(d)).toMatch(/sin dimensiones/);
  });

  it('una query sin modo explicito (el frontend la descarta y el panel dice "No data") falla nombrando el archivo', () => {
    const d = get('platform');
    const expr = searchTarget(d);
    delete expr.metricEditorMode;
    expect(lint(d)).toMatch(/dashboards\/culpable\.json: panel .* debe declarar "metricQueryType": 0 y "metricEditorMode": 1 \(expresion\)/);
    expr.metricEditorMode = 0; // modo de metrica directa en una expresion: tambien es un error
    expect(lint(d)).toMatch(/"metricEditorMode": 1 \(expresion\)/);
    expr.metricEditorMode = 1;
    expect(lint(d)).toBe('');

    const erp = get('erp');
    const direct = firstQueried(erp).targets[0];
    delete direct.metricQueryType;
    expect(lint(erp)).toMatch(/dashboards\/culpable\.json: panel .* debe declarar "metricQueryType": 0 y "metricEditorMode": 0 \(metrica directa\)/);
    direct.metricQueryType = 0;
    direct.metricEditorMode = 1;
    expect(lint(erp)).toMatch(/"metricEditorMode": 0 \(metrica directa\)/);
  });

  it('un log group que no es del manifiesto falla', () => {
    const d = get('erp-logs');
    firstQueried(d).targets[0].logGroups = [{ arn: '', name: '/ecs/otro' }];
    expect(lint(d)).toMatch(/el log group "\/ecs\/otro" no esta en el manifiesto/);
  });

  it('una variable de dashboard no permitida falla', () => {
    const d = get('erp-logs');
    firstQueried(d).targets[0].expression += ' | filter @message like /$secreto/';
    expect(lint(d)).toMatch(/variable \$secreto no permitida/);
  });
});

describe('G3 en rojo', () => {
  it('editable:true falla', () => {
    const d = get('platform');
    d.editable = true;
    expect(lint(d)).toMatch(/culpable\.json: "editable" debe ser false/);
  });

  it('un refresco por debajo del minimo, o vacio en un dashboard sin logs, falla', () => {
    const d = get('platform');
    d.refresh = '10s';
    expect(lint(d)).toMatch(/"refresh" debe ser uno de/);
    d.refresh = '';
    expect(lint(d)).toMatch(/"refresh" debe ser uno de/);
  });

  it('un dashboard con logs que autorefresca, o con rango largo, falla', () => {
    const d = get('erp-logs');
    d.refresh = '5m';
    expect(lint(d)).toMatch(/no autorefresca/);
    d.refresh = '';
    d.time.from = 'now-24h';
    expect(lint(d)).toMatch(/el rango de un dashboard de logs debe ser corto/);
  });

  it('un panel de logs metido en el dashboard principal (que autorefresca) falla', () => {
    const main = get('platform');
    main.panels.push(firstQueried(get('logs')));
    expect(lint(main)).toMatch(/no autorefresca/);
  });

  it('id raiz presente, uid invalido e ids de panel repetidos fallan', () => {
    const d = get('platform');
    d.id = 7;
    d.uid = 'Shop_Dev';
    d.panels[1].id = d.panels[0].id;
    const out = lint(d);
    expect(out).toMatch(/"id" raiz presente/);
    expect(out).toMatch(/"uid" debe ser minusculas/);
    expect(out).toMatch(/id de panel repetido/);
  });

  it('un JSON roto falla nombrando el archivo', () => {
    expect(lintDashboard('{no es json', m, FILE).join('\n')).toMatch(/culpable\.json: no es JSON valido/);
  });

  it('un provider con allowUiUpdates:true o sin disableDeletion falla', () => {
    const bad = 'providers:\n  - editable: false\n    allowUiUpdates: true\n';
    const out = lintProvider(bad, 'provider.yaml').join('\n');
    expect(out).toMatch(/provider.yaml: el provider debe declarar allowUiUpdates: false/);
    expect(out).toMatch(/disableDeletion: true/);
  });
});

describe('G10 en rojo', () => {
  it('latest, un rango, una version incompleta o una imagen ajena fallan nombrando el archivo', () => {
    for (const from of ['FROM grafana/grafana:latest', 'FROM grafana/grafana:13', 'FROM grafana/grafana:^13.1.0', 'FROM grafana/grafana-enterprise:13.1.0', 'FROM alpine:3']) {
      expect(lintDockerfile(`${from}\nCOPY a b\n`, 'Dockerfile.culpable').join('\n')).toMatch(/Dockerfile\.culpable: /);
    }
    expect(lintDockerfile('COPY a b\n', 'Dockerfile.culpable').join('\n')).toMatch(/no hay una linea FROM/);
  });

  it('una version exacta pasa', () => {
    expect(lintDockerfile('FROM grafana/grafana:13.1.0\n', 'Dockerfile')).toEqual([]);
  });
});
