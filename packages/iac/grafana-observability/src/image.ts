import * as fs from 'fs';
import * as path from 'path';
import { GRAFANA_VERSION } from './constants';
import { renderDashboards } from './render';
import { ObservabilityManifest } from './types';

// Contexto de build de la imagen de Grafana (spec D3): dashboards y provisioning DENTRO de la imagen, nunca en EFS (taparia /var/lib/grafana).
// El Dockerfile es estatico: sin `sed` ni build args. Los nombres exactos del manifiesto ya estan sustituidos en cada dashboard.

const capitalize = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function dockerfile(): string {
  return [
    '# Generado por @nextep/grafana-observability: no editar a mano.',
    '# Version pineada a proposito: subirla es un cambio revisado y se sube en todos los ambientes a la vez.',
    `FROM grafana/grafana:${GRAFANA_VERSION}`,
    '',
    '# provisioning/ (datasource y provider) y dashboards/ viven en la imagen, no en EFS: /var/lib/grafana lo monta EFS y taparia los archivos.',
    'COPY provisioning /etc/grafana/provisioning',
    'COPY dashboards /etc/grafana/dashboards',
    '',
  ].join('\n');
}

/** Datasource de CloudWatch con `uid` fijo y credenciales del Task Role (`authType: default`): sin llaves en ningun archivo. */
export function datasourceYaml(m: ObservabilityManifest): string {
  return [
    'apiVersion: 1',
    'datasources:',
    '  - name: CloudWatch',
    '    uid: cloudwatch',
    '    type: cloudwatch',
    '    access: proxy',
    '    isDefault: true',
    '    editable: false',
    '    jsonData:',
    '      authType: default',
    `      defaultRegion: ${m.region}`,
    '',
  ].join('\n');
}

/** Provider de dashboards: solo lectura (`editable: false`, `allowUiUpdates: false`, `disableDeletion: true`). */
export function providerYaml(m: ObservabilityManifest): string {
  return [
    'apiVersion: 1',
    'providers:',
    `  - name: ${m.project}`,
    '    orgId: 1',
    `    folder: ${capitalize(m.project)}`,
    '    type: file',
    '    disableDeletion: true',
    '    editable: false',
    '    updateIntervalSeconds: 30',
    '    allowUiUpdates: false',
    '    options:',
    '      path: /etc/grafana/dashboards',
    '      foldersFromFilesStructure: false',
    '',
  ].join('\n');
}

/** Todos los archivos del contexto de build (`Dockerfile`, `provisioning/**`, `dashboards/*.json`), en orden estable. */
export function renderImage(m: ObservabilityManifest): ReadonlyMap<string, string> {
  const files = new Map<string, string>();
  files.set('Dockerfile', dockerfile());
  files.set('provisioning/datasources/cloudwatch.yaml', datasourceYaml(m));
  files.set('provisioning/dashboards/provider.yaml', providerYaml(m));
  for (const [file, content] of [...renderDashboards(m).dashboards.entries()].sort(([a], [b]) => a.localeCompare(b))) files.set(file, content);
  return files;
}

/**
 * Escribe el contexto de build en `dir`. Borra antes `dashboards/` y `provisioning/` para no dejar dashboards huerfanos de un render anterior
 * (el hash del asset cambia solo si cambia un archivo). Es la unica funcion del paquete que toca el disco.
 */
export function writeImageDir(m: ObservabilityManifest, dir: string): void {
  const files = renderImage(m);
  for (const sub of ['dashboards', 'provisioning']) fs.rmSync(path.join(dir, sub), { recursive: true, force: true });
  for (const [rel, content] of files) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf8');
  }
}
