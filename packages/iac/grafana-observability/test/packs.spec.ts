import * as fs from 'fs';
import * as path from 'path';
import { discover, discoverDirs } from '@nextep/gates';
import { AnyPack, DATASOURCE, lintDashboard, lintDockerfile, lintNavigation, lintProvider, lintSections, ObservabilityManifest, PACKS, renderDashboards, renderImage, SECTION_KINDS, TELEMETRY, Target } from '../src';
import { expectGolden, PKG_ROOT, SHOP_TARGETS, shopManifest } from './helpers';

// Gates G2, G3, G10, G11, G14, G18, G21, G22 y G25 (la parte de packs). NINGUNO importa una lista de packs: los descubren por disco (`src/packs/<id>/index.ts`) y cargan lo que
// encuentran. Un pack nuevo, escrito por quien no leyo la regla, queda sujeto a todos con solo aparecer. Fallan si no encuentran sujetos.

const MIN_PACKS = 4;
const packDirs = discoverDirs(['src/packs/*/index.ts'], { cwd: PKG_ROOT, min: MIN_PACKS });
const isPack = (v: unknown): v is AnyPack => typeof v === 'object' && v !== null && 'appliesTo' in v && 'render' in v && 'iam' in v;

/** Carga el modulo de la carpeta y devuelve el pack que exporta (o undefined: G18 lo reporta nombrando la carpeta). */
function loadPack(dir: string): AnyPack | undefined {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const mod = require(path.join(PKG_ROOT, dir, 'index.ts')) as Record<string, unknown>;
  return Object.values(mod).find(isPack);
}
const disk = packDirs.map((dir) => ({ dir, id: path.posix.basename(dir), pack: loadPack(dir) }));

const PLATFORM_ANCHOR: Target = { kind: 'alb', loadBalancerName: 'shop-dev' };
/** Manifiesto minimo alrededor del ejemplo de un pack (el dashboard `platform` necesita un alb o una rds). */
function wrap(pack: AnyPack, containerInsights: boolean): ObservabilityManifest {
  const example = pack.example as Target;
  const needsPlatform = example.kind === 'ecs-service' || example.kind === 'logs';
  return { project: 'shop', stage: 'dev', region: 'us-east-2', containerInsights, targets: needsPlatform ? [example, PLATFORM_ANCHOR] : [example] };
}

describe('descubrimiento por disco', () => {
  it('encuentra los packs (un gate sin sujetos no prueba nada)', () => {
    expect(packDirs.length).toBeGreaterThanOrEqual(MIN_PACKS);
  });
});

describe('G18: cada pack en disco esta completo y en el catalogo; el catalogo no tiene entradas sin pack', () => {
  it.each(disk.map((d) => [d.id, d] as const))('%s', (_id, d) => {
    const at = `src/packs/${d.id}`;
    const problems: string[] = [];
    if (!d.pack) problems.push(`${at}/index.ts: no exporta un pack (id, appliesTo, requires, example, iam, render)`);
    if (!fs.existsSync(path.join(PKG_ROOT, at, 'README.md'))) problems.push(`${at}/README.md: falta`);
    if (!fs.existsSync(path.join(PKG_ROOT, 'test', 'golden', `${d.id}.json`))) problems.push(`test/golden/${d.id}.json: falta el golden de ${d.id} (UPDATE_GOLDEN=1)`);
    if (d.pack) {
      if (d.pack.id !== d.id) problems.push(`${at}/index.ts: el id del pack (${d.pack.id}) debe coincidir con su carpeta (${d.id})`);
      if (!/^\d+\.\d+\.\d+$/.test(d.pack.version)) problems.push(`${at}/index.ts: version semver exacta (es ${d.pack.version})`);
      if (d.pack.requires.length === 0 || d.pack.requires.some((r) => !(TELEMETRY as readonly string[]).includes(r))) problems.push(`${at}/index.ts: "requires" vacio o con telemetria desconocida`);
      if (d.pack.example.kind !== d.pack.appliesTo) problems.push(`${at}/index.ts: el ejemplo (${d.pack.example.kind}) no es del tipo que atiende (${d.pack.appliesTo})`);
      if (typeof d.pack.iam !== 'function' || !Array.isArray((d.pack.iam as (t: unknown) => unknown)(d.pack.example))) problems.push(`${at}/index.ts: "iam()" debe devolver una lista`);
      // G21: el pack abre cada destino en el que emite paneles con una seccion del catalogo cerrado y el nombre FISICO de su target.
      if (typeof d.pack.section !== 'function') problems.push(`${at}/index.ts: falta "section()" (G21): el pack no dice que es lo que dibuja`);
      else {
        const dests = new Set((d.pack as unknown as { render(t: unknown, c: unknown): { dest?: 'main' | 'logs' }[] }).render(d.pack.example, { project: 'shop', stage: 'dev', region: 'us-east-2', containerInsights: true }).map((p) => p.dest ?? 'main'));
        for (const dest of dests) {
          const s = (d.pack as unknown as { section(t: unknown, dest: 'main' | 'logs'): { kind: string; name: string } }).section(d.pack.example, dest);
          if (!(SECTION_KINDS as readonly string[]).includes(s?.kind)) problems.push(`${at}/index.ts: section(${dest}).kind ${JSON.stringify(s?.kind)} no esta en el catalogo de SectionKind`);
          if (typeof s?.name !== 'string' || s.name.length === 0 || s.name.includes('Token[')) problems.push(`${at}/index.ts: section(${dest}).name debe ser el nombre fisico del target (no vacio, nunca un Token)`);
        }
      }
      // G25: el pack declara que recurso del synth cubre (o `null`, explicito) y como lee el nombre de su target.
      if (!('covers' in d.pack)) problems.push(`${at}/index.ts: falta "covers" (G25): un recurso de su tipo quedaria fuera de la cobertura de findUncovered`);
      else if (d.pack.covers !== null) {
        const c = d.pack.covers as { resourceType: string; nameProperty: string; name(t: unknown): string };
        if (!/^AWS::[A-Za-z0-9]+::[A-Za-z0-9]+$/.test(c.resourceType) || !c.nameProperty || typeof c.name !== 'function' || !c.name(d.pack.example)) problems.push(`${at}/index.ts: "covers" invalido (resourceType AWS::X::Y, nameProperty y name(target) no vacio)`);
      }
      if (!PACKS.some((p) => p.id === d.pack?.id)) problems.push(`${at}/index.ts: el pack no esta en el catalogo src/packs/index.ts`);
    }
    expect(problems.join('\n')).toBe('');
  });

  it('el catalogo no tiene entradas sin carpeta', () => {
    const onDisk = new Set(disk.map((d) => d.id));
    expect(PACKS.filter((p) => !onDisk.has(p.id)).map((p) => `src/packs/index.ts: ${p.id} no tiene carpeta src/packs/${p.id}/`).join('\n')).toBe('');
  });

  it('no hay dos packs para el mismo tipo de target', () => {
    const kinds = PACKS.map((p) => p.appliesTo);
    expect(kinds.filter((k, i) => kinds.indexOf(k) !== i)).toEqual([]);
  });
});

describe('G14: determinismo y golden por pack', () => {
  const ctx = { project: 'shop', stage: 'dev', region: 'us-east-2', containerInsights: true };
  it.each(disk.filter((d) => d.pack).map((d) => [d.id, d.pack as AnyPack] as const))('%s: dos renders dan los mismos bytes y coinciden con el golden', (id, pack) => {
    // El golden lleva tambien las secciones (G21): un cambio de encabezado es un diff revisado, como un cambio de panel.
    const render = (): string => {
      const panels = (pack as unknown as { render(t: unknown, c: typeof ctx): { dest?: 'main' | 'logs' }[] }).render(pack.example, ctx);
      const dests = [...new Set(panels.map((p) => p.dest ?? 'main'))].sort();
      const sections = Object.fromEntries(dests.map((d) => [d, (pack as unknown as { section(t: unknown, d: 'main' | 'logs'): unknown }).section(pack.example, d)]));
      return `${JSON.stringify({ pack: `${pack.id}@${pack.version}`, sections, panels }, null, 2)}\n`;
    };
    expect(render()).toBe(render());
    expectGolden(`${id}.json`, render());
  });
});

describe('G2 y G3: todo dashboard renderizado de todo pack cumple las reglas de queries y de dashboard', () => {
  for (const containerInsights of [true, false]) {
    it.each(disk.filter((d) => d.pack).map((d) => [d.id, d.pack as AnyPack] as const))(`%s (containerInsights=${containerInsights})`, (id, pack) => {
      const m = wrap(pack, containerInsights);
      const { dashboards } = renderDashboards(m);
      expect(dashboards.size).toBeGreaterThan(0);
      const problems = [...dashboards].flatMap(([file, json]) => lintDashboard(json, m, `src/packs/${id} -> ${file}`));
      expect(problems.join('\n')).toBe('');
    });
  }

  it('el manifiesto de referencia completo cumple G2 y G3 en ambos estados de Container Insights', () => {
    for (const ci of [true, false]) {
      const m = shopManifest({ containerInsights: ci });
      const problems = [...renderDashboards(m).dashboards].flatMap(([file, json]) => lintDashboard(json, m, file));
      expect(problems.join('\n')).toBe('');
    }
  });

  it('usa siempre el datasource de CloudWatch con uid fijo', () => {
    for (const json of renderDashboards(shopManifest()).dashboards.values()) {
      for (const p of (JSON.parse(json).panels as { type: string; datasource: unknown }[]).filter((x) => x.type !== 'row')) expect(p.datasource).toEqual(DATASOURCE);
    }
  });

  it('ningun archivo de packs/ escribe un nombre de recurso a mano (los ejemplos son ficticios)', () => {
    const files = discover(['src/packs/*/index.ts'], { cwd: PKG_ROOT, min: MIN_PACKS });
    const offenders = files.filter((f) => /(?:app|targetgroup)\/[a-z0-9-]+\//.test(fs.readFileSync(path.join(PKG_ROOT, f), 'utf8').replace(/`[^`]*`/g, '').replace(/\/\*\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')));
    expect(offenders.map((f) => `${f}: un ancla app/<nombre>/ o targetgroup/<nombre>/ literal; usa albAnchor()/targetGroupAnchor()`).join('\n')).toBe('');
  });
});

describe('G10: la imagen de Grafana lleva version exacta y sale de una sola constante', () => {
  it('el Dockerfile generado es FROM grafana/grafana:<semver exacto>', () => {
    const files = renderImage(shopManifest());
    expect(lintDockerfile(files.get('Dockerfile') ?? '', 'Dockerfile')).toEqual([]);
    expect(files.get('Dockerfile')).not.toMatch(/latest|ARG|sed /);
  });

  it('ningun archivo de src/ fija la imagen de Grafana fuera de la constante', () => {
    const files = discover(['src/**/*.ts'], { cwd: PKG_ROOT, min: 10 });
    const offenders = files.filter((f) => /grafana\/grafana:(\d|latest)/.test(fs.readFileSync(path.join(PKG_ROOT, f), 'utf8')));
    expect(offenders.map((f) => `${f}: fija grafana/grafana:<version> a mano; usa GRAFANA_VERSION de constants.ts`).join('\n')).toBe('');
  });

  it('el provider generado es de solo lectura (G3)', () => {
    expect(lintProvider(renderImage(shopManifest()).get('provisioning/dashboards/provider.yaml') ?? '', 'provider.yaml')).toEqual([]);
  });
});

describe('G11: Container Insights', () => {
  const hasCi = (ci: boolean): boolean => [...renderDashboards(shopManifest({ containerInsights: ci })).dashboards.values()].some((j) => j.includes('ECS/ContainerInsights'));

  it('apagado: ningun dashboard lee ECS/ContainerInsights y requiredTelemetry lo dice', () => {
    expect(hasCi(false)).toBe(false);
    expect(renderDashboards(shopManifest({ containerInsights: false })).requiredTelemetry.containerInsights).toBe(false);
  });

  it('encendido con servicios ECS: los paneles aparecen y requiredTelemetry coincide con el cluster', () => {
    expect(hasCi(true)).toBe(true);
    expect(renderDashboards(shopManifest({ containerInsights: true })).requiredTelemetry.containerInsights).toBe(true);
  });

  it('encendido pero sin ningun panel que lo lea: requiredTelemetry difiere del cluster (el consumidor esta pagando para nada)', () => {
    const m = shopManifest({ containerInsights: true, targets: SHOP_TARGETS.filter((t) => t.kind !== 'ecs-service') });
    expect(renderDashboards(m).requiredTelemetry.containerInsights).toBe(false);
  });
});


describe('G21 y G22: todo dashboard de todo pack lleva sus secciones y su navegacion', () => {
  it.each(disk.filter((d) => d.pack).map((d) => [d.id, d.pack as AnyPack] as const))('%s', (id, pack) => {
    const m = wrap(pack, true);
    const { dashboards, catalog } = renderDashboards(m);
    expect(dashboards.size).toBeGreaterThan(0);
    const problems = [...dashboards].flatMap(([file, json]) => [...lintSections(json, m, `src/packs/${id} -> ${file}`), ...lintNavigation(json, catalog, `src/packs/${id} -> ${file}`)]);
    expect(problems.join('\n')).toBe('');
  });

  it('el manifiesto de referencia completo cumple G21 y G22 con Container Insights encendido y apagado', () => {
    for (const ci of [true, false]) {
      const m = shopManifest({ containerInsights: ci });
      const { dashboards, catalog } = renderDashboards(m);
      expect(catalog.length).toBe(dashboards.size);
      const problems = [...dashboards].flatMap(([file, json]) => [...lintSections(json, m, file), ...lintNavigation(json, catalog, file)]);
      expect(problems.join('\n')).toBe('');
    }
  });
});

describe('G25: lo que cubre cada pack sale del pack, no de una lista', () => {
  it('ningun par de packs cubre el mismo tipo de recurso, y al menos un pack cubre algo', () => {
    const types = disk.flatMap((d) => (d.pack?.covers ? [d.pack.covers.resourceType] : []));
    expect(types.filter((t, i) => types.indexOf(t) !== i)).toEqual([]);
    expect(types.length).toBeGreaterThan(0);
  });
});
