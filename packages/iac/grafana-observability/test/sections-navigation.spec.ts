import { kioskPath, lintNavigation, lintSections, MAX_QUERIES_PER_DASHBOARD, ObservabilityManifest, PACKS, renderDashboards, SECTION_KINDS, sectionTitle, validateManifest } from '../src';
import { SHOP_TARGETS, shopManifest } from './helpers';

// G21 (secciones), G22 (navegacion), G23 (catalogo y uid) y G27 (costo acotado) EN ROJO: los gates verdes sobre los packs reales viven en packs.spec.ts
// (descubren por disco); aqui cada uno se rompe a proposito y el mensaje debe nombrar el archivo culpable. Un gate que nunca falla no prueba nada.

const m = shopManifest({ containerInsights: true });
const r = renderDashboards(m);
const get = (uid: string): Record<string, any> => JSON.parse(r.dashboards.get(`dashboards/shop-dev-${uid}.json`) as string); // eslint-disable-line @typescript-eslint/no-explicit-any
const FILE = 'dashboards/culpable.json';
const sections = (d: unknown): string => lintSections(JSON.stringify(d), m, FILE).join('\n');
const nav = (d: unknown): string => lintNavigation(JSON.stringify(d), r.catalog, FILE).join('\n');

describe('G21 en rojo: secciones', () => {
  it('el dashboard real cumple (control)', () => {
    for (const [file, json] of r.dashboards) expect(lintSections(json, m, file)).toEqual([]);
  });

  it('un dashboard cuyo primer panel no es un row falla nombrando el archivo', () => {
    const d = get('platform');
    d.panels.shift();
    expect(sections(d)).toMatch(/dashboards\/culpable\.json: el primer panel debe ser un "row" de seccion/);
    expect(sections(d)).toMatch(/dashboards\/culpable\.json: el panel "Peticiones" no tiene un "row" antes/);
  });

  it('un row con un tipo fuera del catalogo cerrado falla', () => {
    const d = get('platform');
    d.panels[0].title = 'Cosa · ALB shop-dev';
    expect(sections(d)).toMatch(/culpable\.json: el "row" "Cosa · ALB shop-dev" debe empezar por un tipo de seccion del catalogo/);
  });

  it('un row sin el nombre FISICO del target falla (ni un Token ni un nombre inventado)', () => {
    const d = get('platform');
    d.panels[0].title = 'Balanceador · ALB inventado';
    expect(sections(d)).toMatch(/culpable\.json: el "row" "Balanceador · ALB inventado" no contiene el nombre fisico de ningun target/);
  });

  it('un row colapsado falla: en el kiosco nadie puede abrirlo', () => {
    const d = get('platform');
    d.panels[0].collapsed = true;
    expect(sections(d)).toMatch(/culpable\.json: el "row" .* debe ir sin colapsar/);
  });

  it('el titulo de cada row sale de section() del pack: <kind> · <what> <name>, con kind del catalogo', () => {
    for (const e of r.catalog) for (const title of e.sections) expect(SECTION_KINDS.some((k) => title.startsWith(`${k} · `))).toBe(true);
    expect(sectionTitle({ kind: 'Logs', name: '/ecs/a' })).toBe('Logs · /ecs/a');
    expect(sectionTitle({ kind: 'Balanceador', what: 'ALB', name: 'shop-dev' })).toBe('Balanceador · ALB shop-dev');
  });

  it('platform trae una seccion por recurso aunque compartan dashboard (ALB y RDS), cada una abriendo fila nueva', () => {
    const d = get('platform');
    const rows = d.panels.filter((p: { type: string }) => p.type === 'row');
    expect(rows.map((p: { title: string }) => p.title)).toEqual(['Balanceador · ALB shop-dev', 'Base de datos · RDS shop-dev-db']);
    for (const row of rows) expect(row.gridPos).toMatchObject({ x: 0, w: 24, h: 1 });
    const ys = d.panels.map((p: { gridPos: { y: number } }) => p.gridPos.y);
    expect(ys).toEqual([...ys].sort((a: number, b: number) => a - b)); // las secciones no se mezclan en la rejilla
  });

  it('un pack sin section() hace fallar el render nombrando el pack (no un TypeError)', () => {
    const alb = PACKS.find((p) => p.id === 'alb') as unknown as { section?: unknown };
    const saved = alb.section;
    delete alb.section;
    try {
      expect(() => renderDashboards(m)).toThrow(/El pack "alb" no declara section\(\) \(G21\)/);
    } finally {
      alb.section = saved;
    }
  });
});

describe('G22 en rojo: navegacion', () => {
  it('el dashboard real cumple (control): un link por cada OTRO dashboard, URL de kiosco, sin hideLinks', () => {
    for (const [file, json] of r.dashboards) expect(lintNavigation(json, r.catalog, file)).toEqual([]);
    const d = get('platform');
    expect(d.links.map((l: { url: string }) => l.url)).toEqual(r.catalog.filter((e) => e.uid !== 'shop-dev-platform').map((e) => kioskPath(e.uid, e.dest)));
    expect(JSON.stringify([...r.dashboards.values()])).not.toContain('hideLinks');
  });

  it('un dashboard sin links queda huerfano y falla nombrando el archivo y el destino que falta', () => {
    const d = get('erp');
    d.links = [];
    expect(nav(d)).toMatch(/dashboards\/culpable\.json: falta el link a "Inicio" \(shop-dev-platform\): un dashboard no puede quedar huerfano/);
  });

  it('un link a un uid que no es del catalogo falla', () => {
    const d = get('erp');
    d.links[0].url = kioskPath('shop-dev-fantasma');
    expect(nav(d)).toMatch(/culpable\.json: el link .* apunta a .*shop-dev-fantasma.*que no es el kiosco de otro dashboard del catalogo/);
  });

  it('_dash.hideLinks falla: con ese flag Grafana no pinta los links (S1: 0 visibles con el flag, 5 sin el)', () => {
    const d = get('erp');
    d.links[0].url += '&_dash.hideLinks=true';
    expect(nav(d)).toMatch(/culpable\.json: lleva "_dash\.hideLinks"/);
  });

  it('el buscador de logs es visible: todo dashboard de logs lleva la variable `filter` y NINGUN link a el oculta las variables', () => {
    const logs = r.catalog.filter((e) => e.dest === 'logs');
    expect(logs.length).toBeGreaterThan(0); // un gate que no encuentra sujetos pasa en verde sin probar nada
    for (const e of logs) {
      const d = JSON.parse(r.dashboards.get(`dashboards/${e.uid}.json`)!);
      expect(d.templating.list.map((v: { name: string; type: string }) => `${v.name}:${v.type}`)).toContain('filter:textbox');
      for (const [file, json] of r.dashboards) {
        for (const l of JSON.parse(json).links) if (l.url.startsWith(`/d/${e.uid}?`)) expect({ file, url: l.url }).toEqual({ file, url: kioskPath(e.uid, 'logs') });
      }
    }
  });

  it('un link a un dashboard de logs que oculta las variables falla: el buscador quedaria invisible', () => {
    const d = get('erp');
    const logsEntry = r.catalog.find((e) => e.dest === 'logs' && d.links.some((l: { url: string }) => l.url.startsWith(`/d/${e.uid}?`)))!;
    const link = d.links.find((l: { url: string }) => l.url.startsWith(`/d/${logsEntry.uid}?`))!;
    link.url = kioskPath(logsEntry.uid, 'main');
    expect(nav(d)).toMatch(/culpable\.json: el link .* apunta a .*hideVariables.*que no es el kiosco de otro dashboard del catalogo/);
  });

  it('un link por tag (type "dashboards") falla: pierde `kiosk` al saltar (S1)', () => {
    const d = get('erp');
    d.links = [{ type: 'dashboards', tags: ['nextep-obs'], title: 'Dashboards', asDropdown: false }];
    expect(nav(d)).toMatch(/culpable\.json: el link "Dashboards" debe ser type "link" con la URL de kiosco ya armada/);
  });

  it('un link sin las banderas de kiosco falla (no es la URL del catalogo)', () => {
    const d = get('erp');
    d.links[0].url = d.links[0].url.replace('&kiosk', '');
    expect(nav(d)).toMatch(/no es el kiosco de otro dashboard del catalogo/);
  });

  it('sin el tag nextep-obs, o linkeandose a si mismo, falla', () => {
    const d = get('erp');
    d.tags = ['logs'];
    expect(nav(d)).toMatch(/culpable\.json: le falta el tag "nextep-obs"/);
    const e = get('erp');
    e.links.push({ ...e.links[0], url: kioskPath('shop-dev-erp') });
    expect(nav(e)).toMatch(/no es el kiosco de otro dashboard del catalogo/);
  });

  it('los links no arrastran el rango de tiempo (keepTime false): los logs abren en su rango corto (G3, Logs Insights cobra por GB)', () => {
    for (const json of r.dashboards.values()) for (const l of JSON.parse(json).links) expect(l.keepTime).toBe(false);
  });
});

describe('G23: catalogo y uid', () => {
  it('el catalogo lista EXACTAMENTE los dashboards generados, en el orden del manifiesto, y platform primero', () => {
    expect(r.catalog.map((e) => `dashboards/${e.uid}.json`)).toEqual([...r.dashboards.keys()]);
    expect(r.catalog[0]).toMatchObject({ uid: r.platformUid, label: 'Inicio', scope: 'platform', dest: 'main' });
    for (const e of r.catalog) {
      const d = JSON.parse(r.dashboards.get(`dashboards/${e.uid}.json`) as string);
      expect(e.title).toBe(d.title);
      expect(e.sections).toEqual(d.panels.filter((p: { type: string }) => p.type === 'row').map((p: { title: string }) => p.title));
    }
  });

  it('uid unico, <= 40 y etiqueta unica por dashboard', () => {
    const uids = r.catalog.map((e) => e.uid);
    expect(new Set(uids).size).toBe(uids.length);
    expect(Math.max(...uids.map((u) => u.length))).toBeLessThanOrEqual(40);
    const labels = r.catalog.map((e) => e.label);
    expect(new Set(labels).size).toBe(labels.length);
  });

  it('el alcance de un servicio pierde el prefijo del proyecto UNA vez; sin el prefijo, se queda igual (D3)', () => {
    const uidOf = (service: string): string =>
      renderDashboards(shopManifest({ targets: [{ kind: 'ecs-service', cluster: 'shop-dev', service, options: { logGroup: '/ecs/x' } }, SHOP_TARGETS[2]!] })).catalog.map((e) => e.uid).find((u) => !/platform|-logs$/.test(u)) as string;
    expect(uidOf('shop-erp')).toBe('shop-dev-erp');
    expect(uidOf('erp')).toBe('shop-dev-erp');
    expect(uidOf('kitchen')).toBe('shop-dev-kitchen');
    expect(uidOf('shopper')).toBe('shop-dev-shopper'); // "shop" a secas no es el prefijo "shop-"
  });

  it('mismo manifiesto, mismo catalogo y mismos bytes (G14), con rows y links', () => {
    const a = renderDashboards(shopManifest({ containerInsights: true }));
    const b = renderDashboards(shopManifest({ containerInsights: true }));
    expect(JSON.stringify(a.catalog)).toBe(JSON.stringify(b.catalog));
    expect([...a.dashboards]).toEqual([...b.dashboards]);
  });

  it('un alcance sin paneles no entra al catalogo (un servicio sin logGroup no tiene dashboard -logs)', () => {
    const only = renderDashboards(shopManifest({ targets: [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp' }, SHOP_TARGETS[2]!] }));
    expect(only.catalog.map((e) => e.uid)).toEqual(['shop-dev-platform', 'shop-dev-erp']);
    for (const json of only.dashboards.values()) expect(JSON.parse(json).links).toHaveLength(1);
  });
});

describe('G27: costo acotado', () => {
  const queriesOf = (json: string): number => (JSON.parse(json).panels as { targets?: unknown[] }[]).reduce((n, p) => n + (p.targets?.length ?? 0), 0);

  it('el tope es mayor que lo medido en el manifiesto de referencia (la medicion es la fuente del tope, no al reves)', () => {
    const observed = Math.max(...[...r.dashboards.values()].map(queriesOf));
    expect(observed).toBe(21);
    expect(MAX_QUERIES_PER_DASHBOARD).toBeGreaterThanOrEqual(observed);
    expect(MAX_QUERIES_PER_DASHBOARD).toBe(40);
  });

  it('un manifiesto que desborda el tope en un dashboard falla nombrando el dashboard y el numero', () => {
    const albs: ObservabilityManifest['targets'] = ['shop-a', 'shop-b', 'shop-c'].map((loadBalancerName) => ({ kind: 'alb', loadBalancerName }));
    expect(() => renderDashboards(shopManifest({ targets: [...albs, SHOP_TARGETS[3]!] }))).toThrow(/dashboard shop-dev-platform: 43 queries de CloudWatch \(maximo 40, G27\)/);
    expect(() => renderDashboards(shopManifest({ targets: albs }))).not.toThrow(); // 33 <= 40
  });
});

describe('G1/G23 en rojo: el manifiesto no puede tomar un alcance reservado', () => {
  it('un servicio `logs` o `platform` falla nombrando el campo', () => {
    const bad = shopManifest({ targets: [{ kind: 'ecs-service', cluster: 'shop-dev', service: 'platform' }, SHOP_TARGETS[2]!] });
    expect(validateManifest(bad).join('\n')).toMatch(/targets\[0\]\.service: el alcance "platform" .* esta reservado/);
  });
});
