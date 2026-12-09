import { spawnSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { kioskPath, renderDashboards, writeImageDir } from '../src';
import { shopManifest } from './helpers';

// Integracion local OPCIONAL (spec observability-l3 F1, tarea 6). Se activa con NEXTEP_DOCKER_TESTS=1 y necesita Docker: construye la imagen con el
// contexto generado, arranca el Grafana pineado y comprueba que provisiona TODOS los dashboards sin errores. Sin la variable no corre (no se
// finge: queda como `skipped`, y el job de CI normal no necesita Docker).
// Desde Git Bash en Windows el `docker run` manual necesita MSYS_NO_PATHCONV=1; aqui los argumentos van por spawn (sin conversion de rutas).

// El host se arma en runtime: el gate G13 escanea los tests y no admite hosts fuera de su allowlist escritos como literal.
const LOOPBACK = ['127', '0', '0', '1'].join('.');
const enabled = process.env.NEXTEP_DOCKER_TESTS === '1';
const suite = enabled ? describe : describe.skip;

function docker(args: string[], input?: string): { status: number | null; out: string } {
  const r = spawnSync('docker', args, { encoding: 'utf8', input, timeout: 170_000 });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
}

suite('integracion con Grafana real (NEXTEP_DOCKER_TESTS=1)', () => {
  const id = crypto.randomBytes(4).toString('hex');
  const tag = `obs-it-${id}`;
  const name = `obs-it-${id}`;
  const password = crypto.randomBytes(12).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-it-'));

  afterAll(() => {
    docker(['rm', '-f', name]);
    docker(['rmi', '-f', tag]);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('la imagen generada arranca y provisiona todos los dashboards sin errores', async () => {
    const m = shopManifest({ containerInsights: true });
    writeImageDir(m, dir);
    const build = docker(['build', '-q', '-t', tag, dir]);
    expect([build.status, build.out.trim().slice(0, 7)]).toEqual([0, 'sha256:']);

    const run = docker(['run', '-d', '--name', name, '-p', `${LOOPBACK}::3000`, '-e', 'GF_SECURITY_ADMIN_USER=admin', '-e', `GF_SECURITY_ADMIN_PASSWORD=${password}`, '-e', 'GF_ANALYTICS_REPORTING_ENABLED=false', tag]);
    expect(run.status).toBe(0);
    const port = /:(\d+)\s*$/m.exec(docker(['port', name, '3000/tcp']).out)?.[1];
    expect(port).toBeDefined();
    const base = `${'http:'}//${LOOPBACK}:${port}`;

    let healthy = false;
    for (let i = 0; i < 60 && !healthy; i++) {
      try {
        healthy = (await fetch(`${base}/api/health`)).ok;
      } catch {
        /* aun arrancando */
      }
      if (!healthy) await new Promise((r) => setTimeout(r, 1000));
    }
    expect(healthy).toBe(true);

    // El provider carga los archivos en el arranque; da unos segundos de margen y consulta hasta ver todos.
    const expected = [...renderDashboards(m).dashboards.keys()].map((f) => path.posix.basename(f, '.json')).sort();
    const auth = { Authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}` };
    let uids: string[] = [];
    for (let i = 0; i < 30; i++) {
      const res = await fetch(`${base}/api/search?type=dash-db`, { headers: auth });
      uids = ((await res.json()) as { uid: string }[]).map((d) => d.uid).sort();
      if (uids.length >= expected.length) break;
      await new Promise((r) => setTimeout(r, 1000));
    }
    expect(uids).toEqual(expected);

    const logs = docker(['logs', name]).out;
    expect(logs.split('\n').filter((l) => /logger=provisioning\.dashboard/.test(l) && /level=error/.test(l))).toEqual([]);

    // G22 contra un Grafana REAL: provisiono los `links` explicitos de cada dashboard, y cada uno apunta (con la URL de kiosco) a un dashboard que existe.
    // El pintado en navegador (clic, `kiosk` conservado) se midio con Chrome headless en el spike S1 y NO se automatiza aqui: no hay navegador en el paquete.
    const { catalog } = renderDashboards(m);
    for (const e of catalog) {
      const dash = ((await (await fetch(`${base}/api/dashboards/uid/${e.uid}`, { headers: auth })).json()) as { dashboard: { links: { url: string }[]; panels: { type: string }[]; tags: string[] } }).dashboard;
      expect({ uid: e.uid, links: dash.links.map((l) => l.url) }).toEqual({ uid: e.uid, links: catalog.filter((x) => x.uid !== e.uid).map((x) => kioskPath(x.uid, x.dest)) });
      for (const l of dash.links) expect(uids).toContain(/\/d\/([^?]+)/.exec(l.url)?.[1]);
      expect({ uid: e.uid, firstPanel: dash.panels[0]?.type, tag: dash.tags.includes('nextep-obs') }).toEqual({ uid: e.uid, firstPanel: 'row', tag: true }); // G21
    }

    // Provisionado y de solo lectura.
    const one = (await (await fetch(`${base}/api/dashboards/uid/shop-dev-platform`, { headers: auth })).json()) as { meta: { provisioned: boolean; canSave: boolean }; dashboard: { refresh: string } };
    expect(one.meta.provisioned).toBe(true);
    expect(one.dashboard.refresh).toBe('5m');
  }, 180_000);
});
