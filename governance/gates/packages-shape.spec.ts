import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { discover, REPO_ROOT } from '@governance/gates/_discovery';
import { binPaths, checkDomainLayout, checkLicenseFiles, checkPackageShape, checkUniqueNames, DOMAINS, LICENSE_SHA256, PackageFacts, PackageManifest } from '@governance/lib/packages-shape';
import { checkPublishConfig, checkTarballContents, checkTarballLayout } from '@governance/lib/guardrails-package';

// Forma de TODO paquete de packages/<dominio>/<paquete> (descubierto por disco: un paquete nuevo queda sujeto con solo aparecer) y contenido de su tarball real.
// Un gate que no encuentra paquetes no prueba nada: el minimo es 2 (@nextep/cdk-guardrails y @nextep/gates).

const GOOD: PackageFacts = {
  dir: 'packages/iac/demo',
  hasReadme: true,
  hasBuildConfig: true,
  manifest: {
    name: '@nextep/demo',
    version: '0.1.0',
    private: true,
    license: 'Apache-2.0',
    description: 'demo',
    main: 'dist/index.js',
    types: 'dist/index.d.ts',
    engines: { node: '>=22' },
    files: ['dist', 'README.md'],
    scripts: { build: 'tsc', prepack: 'tsc' },
  },
};
const withManifest = (over: Partial<PackageManifest>): PackageFacts => ({ ...GOOD, manifest: { ...GOOD.manifest, ...over } });

describe('forma de un paquete (unit): cada guard en rojo nombrando el archivo', () => {
  it('un paquete correcto pasa', () => {
    expect(checkPackageShape(GOOD)).toEqual([]);
  });

  it.each([
    ['nombre fuera del scope', { name: 'demo' }, /"name" debe empezar por @nextep\//],
    ['el directorio no coincide con el nombre', { name: '@nextep/otro' }, /el directorio \(demo\) debe coincidir/],
    ['version flotante', { version: '^0.1.0' }, /"version" debe ser semver exacto/],
    ['sin private: true (riesgo de npm publish)', { private: undefined }, /debe declarar "private": true/],
    ['sin licencia', { license: undefined }, /"license" debe ser "Apache-2.0"/],
    ['licencia distinta (UNLICENSED)', { license: 'UNLICENSED' }, /"license" debe ser "Apache-2.0" \(es "UNLICENSED"\)/],
    ['con publishConfig', { publishConfig: { registry: 'https://x.example.com' } }, /"publishConfig" esta prohibido/],
    ['files comodin', { files: ['.'] }, /"files" no puede ser un comodin/],
    ['sin files', { files: undefined }, /"files" debe ser una lista explicita/],
    ['sin scripts de build', { scripts: {} }, /faltan los scripts "build" y "prepack"/],
    ['dependencia hacia el workspace', { dependencies: { '@nextep/gates': 'workspace:*' } }, /un enlace local no sobrevive al tarball/],
    ['dependencia flotante', { dependencies: { yaml: '^2.0.0' } }, /version flotante/],
  ])('%s', (_n, over, expected) => {
    const out = checkPackageShape(withManifest(over as Partial<PackageManifest>)).join('\n');
    expect(out).toMatch(/packages\/iac\/demo\/package\.json/);
    expect(out).toMatch(expected);
  });

  it('sin README o sin tsconfig.build.json: falla nombrando el archivo', () => {
    expect(checkPackageShape({ ...GOOD, hasReadme: false }).join('\n')).toMatch(/packages\/iac\/demo\/README\.md: falta/);
    expect(checkPackageShape({ ...GOOD, hasBuildConfig: false }).join('\n')).toMatch(/packages\/iac\/demo\/tsconfig\.build\.json: falta/);
  });

  it('dos paquetes con el mismo nombre', () => {
    expect(checkUniqueNames([GOOD, { ...GOOD, dir: 'packages/iac/copia' }]).join('\n')).toMatch(/packages\/iac\/copia\/package\.json: el nombre @nextep\/demo ya lo usa packages\/iac\/demo/);
  });

  describe('LICENSE y NOTICE (checkLicenseFiles)', () => {
    const NOTICE = 'x\nCopyright 2026 Titular\n';
    const PKG = { dir: 'packages/iac/demo', licenseSha: LICENSE_SHA256 as string | undefined, notice: NOTICE as string | undefined };
    const ok = { rootLicenseSha: LICENSE_SHA256 as string | undefined, rootNotice: NOTICE as string | undefined, packages: [PKG] };

    it('una configuracion correcta pasa', () => {
      expect(checkLicenseFiles(ok)).toEqual([]);
    });

    it.each([
      ['sin LICENSE en la raiz', { ...ok, rootLicenseSha: undefined }, /^LICENSE: falta en la raiz/],
      ['LICENSE editado en la raiz', { ...ok, rootLicenseSha: 'abc' }, /LICENSE: no es el texto canonico de Apache-2\.0/],
      ['sin NOTICE en la raiz', { ...ok, rootNotice: undefined }, /^NOTICE: falta en la raiz/],
      ['NOTICE sin copyright', { ...ok, rootNotice: 'nada' }, /NOTICE: debe llevar una linea "Copyright/],
      ['el paquete no lleva LICENSE', { ...ok, packages: [{ ...PKG, licenseSha: undefined }] }, /packages\/iac\/demo\/LICENSE: falta/],
      ['el LICENSE del paquete difiere', { ...ok, packages: [{ ...PKG, licenseSha: 'otro' }] }, /packages\/iac\/demo\/LICENSE: difiere/],
      ['el paquete no lleva NOTICE', { ...ok, packages: [{ ...PKG, notice: undefined }] }, /packages\/iac\/demo\/NOTICE: falta/],
      ['el NOTICE del paquete difiere', { ...ok, packages: [{ ...PKG, notice: 'otro' }] }, /packages\/iac\/demo\/NOTICE: difiere/],
    ])('%s', (_n, facts, expected) => {
      expect(checkLicenseFiles(facts).join('\n')).toMatch(expected);
    });
  });

  describe('dominios (checkDomainLayout)', () => {
    const ok = {
      entries: DOMAINS.map((name) => ({ name, isDir: true })),
      domainsWithReadme: [...DOMAINS] as string[],
      packageDirs: ['packages/iac/demo', 'packages/back/otro'],
    };

    it('una estructura correcta pasa', () => {
      expect(checkDomainLayout(ok)).toEqual([]);
    });

    it.each([
      ['un paquete suelto en packages/ (forma plana antigua)', { ...ok, entries: [...ok.entries, { name: 'demo', isDir: true }], packageDirs: ['packages/demo'] }, /packages\/demo: no es un dominio declarado/],
      ['un paquete a una profundidad equivocada', { ...ok, packageDirs: ['packages/iac/sub/demo'] }, /packages\/iac\/sub\/demo: un paquete debe vivir en packages\/<dominio>\/<paquete>/],
      ['un paquete en un dominio no declarado', { ...ok, packageDirs: ['packages/otro/demo'] }, /packages\/otro\/demo: un paquete debe vivir en packages\/<dominio>\/<paquete>/],
      ['un archivo suelto en packages/', { ...ok, entries: [...ok.entries, { name: 'notas.md', isDir: false }] }, /packages\/notas\.md: los archivos sueltos no van/],
      ['un dominio en disco sin declarar', { ...ok, entries: [...ok.entries, { name: 'nuevo', isDir: true }] }, /packages\/nuevo: no es un dominio declarado/],
      ['un dominio declarado sin carpeta (entrada obsoleta)', { ...ok, entries: ok.entries.filter((e) => e.name !== 'mobile') }, /packages\/mobile: dominio declarado en DOMAINS sin carpeta en disco/],
      ['un dominio sin README', { ...ok, domainsWithReadme: ok.domainsWithReadme.filter((d) => d !== 'front') }, /packages\/front\/README\.md: falta/],
    ])('%s', (_n, facts, expected) => {
      expect(checkDomainLayout(facts).join('\n')).toMatch(expected);
    });
  });

  it('binPaths acepta string y mapa', () => {
    expect(binPaths({ bin: 'bin/a.js' })).toEqual(['bin/a.js']);
    expect(binPaths({ bin: { a: 'bin/a.js', b: 'bin/b.js' } })).toEqual(['bin/a.js', 'bin/b.js']);
    expect(binPaths({})).toEqual([]);
  });
});

// --- Los gates: recorren el disco -------------------------------------------------------------------------------------------

const manifests = discover(['packages/*/*/package.json'], { min: 2 });
const facts: PackageFacts[] = manifests.map((rel) => {
  const dir = path.posix.dirname(rel);
  return {
    dir,
    manifest: JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8')) as PackageManifest,
    hasReadme: fs.existsSync(path.join(REPO_ROOT, dir, 'README.md')),
    hasBuildConfig: fs.existsSync(path.join(REPO_ROOT, dir, 'tsconfig.build.json')),
  };
});

describe('dominios de packages/ (descubrimiento por disco)', () => {
  it('cada paquete vive en packages/<dominio>/<paquete>, la lista DOMAINS coincide con el disco y cada dominio tiene README', () => {
    const entries = fs.readdirSync(path.join(REPO_ROOT, 'packages'), { withFileTypes: true }).map((e) => ({ name: e.name, isDir: e.isDirectory() }));
    // Un paquete plano (packages/<x>/) aparece en `entries` como un directorio que no es dominio, y el gate lo nombra.
    const domainsWithReadme = DOMAINS.filter((d) => fs.existsSync(path.join(REPO_ROOT, 'packages', d, 'README.md')));
    expect(checkDomainLayout({ entries, domainsWithReadme, packageDirs: facts.map((f) => f.dir) })).toEqual([]);
  });
});

describe('forma de los paquetes (descubrimiento por disco)', () => {
  it.each(facts.map((f) => [f.dir, f] as const))('%s cumple la forma de paquete', (_dir, f) => {
    expect(checkPackageShape(f)).toEqual([]);
    expect(checkPublishConfig(f.manifest as never).filter((m) => !m.includes('"files"'))).toEqual([]);
  });

  it('los nombres son unicos', () => {
    expect(checkUniqueNames(facts)).toEqual([]);
  });

  it('LICENSE y NOTICE: texto canonico en la raiz y copia identica en cada paquete', () => {
    const read = (rel: string): Buffer | undefined => {
      const abs = path.join(REPO_ROOT, rel);
      return fs.existsSync(abs) ? fs.readFileSync(abs) : undefined;
    };
    const sha = (b: Buffer | undefined): string | undefined => (b ? crypto.createHash('sha256').update(b).digest('hex') : undefined);
    const problems = checkLicenseFiles({
      rootLicenseSha: sha(read('LICENSE')),
      rootNotice: read('NOTICE')?.toString('utf8'),
      packages: facts.map((f) => ({ dir: f.dir, licenseSha: sha(read(`${f.dir}/LICENSE`)), notice: read(`${f.dir}/NOTICE`)?.toString('utf8') })),
    });
    expect(problems).toEqual([]);
  });
});

describe('GR8: el tarball REAL de cada paquete (npm pack --dry-run) no lleva cuentas, ARNs ni publishConfig', () => {
  jest.setTimeout(240_000);

  it.each(facts.map((f) => [f.dir, f] as const))('%s', (_dir, f) => {
    const pkgDir = path.join(REPO_ROOT, f.dir);
    const tsc = require.resolve('typescript/bin/tsc');
    const work = path.join(os.tmpdir(), `nextep-pack-${process.pid}-${path.basename(f.dir)}`);
    // El tarball se arma sobre una copia del paquete con su dist compilado: no se ensucia el arbol y se prueba lo que se publicaria.
    fs.rmSync(work, { recursive: true, force: true });
    fs.cpSync(pkgDir, work, { recursive: true, filter: (src) => !/[\\/](node_modules|dist)([\\/]|$)/.test(src) });
    const build = spawnSync(process.execPath, [tsc, '-p', path.join(pkgDir, 'tsconfig.build.json'), '--outDir', path.join(work, 'dist')], { encoding: 'utf8' });
    expect({ status: build.status, out: build.stdout + build.stderr }).toEqual({ status: 0, out: '' });

    const pack = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
      cwd: work,
      encoding: 'utf8',
      shell: process.platform === 'win32',
    });
    expect(pack.status).toBe(0);
    const listing = JSON.parse(pack.stdout) as { files: { path: string }[] }[];
    const paths = (listing[0]?.files ?? []).map((x) => x.path);
    expect(paths.length).toBeGreaterThan(3);

    const required = ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'dist/index.js', 'dist/index.d.ts', ...binPaths(f.manifest)];
    expect(checkTarballLayout(paths, required, ['src/', 'test/', 'fixtures/', 'node_modules/'])).toEqual([]);
    const contents = paths.map((p) => ({ file: `${f.dir}: ${p}`, text: fs.readFileSync(path.join(work, p), 'utf8') }));
    expect(checkTarballContents(contents)).toEqual([]);
    fs.rmSync(work, { recursive: true, force: true });
  });
});
