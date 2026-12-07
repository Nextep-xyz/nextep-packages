import { GrafanaObservabilityProps } from './props';

// Validacion de las props del construct (lo que no es el manifiesto: ese lo valida `validateManifest`, G1). Devuelve problemas con la ruta del
// campo culpable; el constructor los une en un solo error.

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,}$/;
const PATH = /^\/[a-z0-9][a-z0-9/_-]*[a-z0-9]$/;
const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;
const ACCESS_KEYS: Record<string, readonly string[]> = { kiosk: ['mode', 'allowedCidrs', 'embedding'], login: ['mode', 'embedding'] };

function cidrProblem(c: unknown): string | undefined {
  if (typeof c !== 'string') return 'debe ser un string';
  const m = CIDR.exec(c);
  if (!m) return `${JSON.stringify(c)} no es un CIDR IPv4 (a.b.c.d/n)`;
  const [a, b, d, e, bits] = m.slice(1).map(Number) as [number, number, number, number, number];
  if ([a, b, d, e].some((o) => o > 255) || bits > 32) return `${JSON.stringify(c)} tiene octetos o mascara fuera de rango`;
  // 0.0.0.0/0 (y cualquier /0) no restringe nada: seria un candado de adorno.
  if (bits === 0) return `${JSON.stringify(c)} abre a todo internet; omite allowedCidrs si no quieres restringir`;
  return undefined;
}

export function validateProps(props: GrafanaObservabilityProps): string[] {
  const out: string[] = [];
  const { ingress } = props;
  const access = props.access ?? { mode: 'kiosk' as const };

  // --- acceso (G5): el rol anonimo no se configura; ninguna clave extra ---
  const keys = ACCESS_KEYS[(access as { mode: string }).mode];
  if (!keys) out.push(`access.mode: ${JSON.stringify((access as { mode: unknown }).mode)} no es kiosk ni login`);
  else {
    for (const k of Object.keys(access)) if (!keys.includes(k)) out.push(`access.${k}: propiedad no admitida en modo ${access.mode} (el rol anonimo es siempre Viewer y no se configura)`);
  }
  if (access.embedding !== undefined && typeof access.embedding !== 'boolean') out.push('access.embedding: debe ser boolean');
  if (access.mode === 'kiosk' && access.allowedCidrs !== undefined) {
    if (!Array.isArray(access.allowedCidrs) || access.allowedCidrs.length === 0) out.push('access.allowedCidrs: si se declara, debe tener al menos un CIDR');
    else {
      access.allowedCidrs.forEach((c, i) => {
        const p = cidrProblem(c);
        if (p) out.push(`access.allowedCidrs[${i}]: ${p}`);
      });
      // Un maximo de la regla del listener: 5 valores por condicion.
      if (access.allowedCidrs.length > 5) out.push('access.allowedCidrs: un listener admite hasta 5 CIDR por regla');
    }
  }

  // --- ingress (G7) ---
  if (ingress.kind === 'alb-host') {
    if (typeof ingress.hostname !== 'string' || !HOSTNAME.test(ingress.hostname)) out.push(`ingress.hostname: ${JSON.stringify(ingress.hostname)} no es un FQDN en minusculas (sin comodines ni esquema)`);
  }
  if (ingress.kind === 'alb-path') {
    if (typeof ingress.path !== 'string' || !PATH.test(ingress.path)) out.push(`ingress.path: ${JSON.stringify(ingress.path)} debe empezar por "/" y no terminar en "/" (p. ej. /grafana)`);
    if (typeof ingress.rootUrl !== 'string' || !/^https:\/\/[^\s/]+\/.+\/$/.test(ingress.rootUrl)) out.push(`ingress.rootUrl: debe ser https://<host>/<ruta>/ con "/" final (es ${JSON.stringify(ingress.rootUrl)})`);
    // El origen de Grafana quedaria dentro del de la aplicacion: un kiosco anonimo ahi mezclaria cookies y XSS con los de la app.
    if (access.mode === 'kiosk') out.push('ingress.kind "alb-path" con access "kiosk": un Grafana anonimo bajo el origen de la aplicacion mezcla cookies y XSS con los de la app. Usa access: { mode: "login" } o ingress "alb-host"');
  }
  if (ingress.kind !== 'none' && !['alb-host', 'alb-path'].includes(ingress.kind)) out.push(`ingress.kind: ${JSON.stringify((ingress as { kind: unknown }).kind)} no es alb-host, alb-path ni none`);
  if (ingress.kind !== 'none' && ingress.kind !== undefined) {
    if (!Number.isInteger(ingress.priority) || ingress.priority < 1 || ingress.priority > 50000) out.push(`ingress.priority: debe ser un entero entre 1 y 50000 (es ${JSON.stringify(ingress.priority)})`);
  }
  if (ingress.kind === 'none' && access.mode === 'kiosk' && 'allowedCidrs' in access && access.allowedCidrs) out.push('access.allowedCidrs: sin ingress no hay regla de listener que restringir');

  // --- tamano ---
  if (props.size?.cpu !== undefined && ![256, 512].includes(props.size.cpu)) out.push(`size.cpu: debe ser 256 o 512 (es ${props.size.cpu})`);
  if (props.size?.memoryMiB !== undefined && ![1024, 2048].includes(props.size.memoryMiB)) out.push(`size.memoryMiB: debe ser 1024 o 2048 (es ${props.size.memoryMiB})`);

  // --- retencion y tags (G15, G16) ---
  if (props.logRetention === undefined || props.logRetention === null) out.push('logRetention: obligatoria; sale de la fuente unica de retencion del proyecto (NX-LOG-001), el construct no inventa una');
  const tagEntries = Object.entries(props.tags ?? {});
  if (tagEntries.length === 0) out.push('tags: obligatorios; al menos un tag `nextep:*` del proyecto');
  for (const [k, v] of tagEntries) {
    if (!k.startsWith('nextep:')) out.push(`tags.${k}: las claves deben empezar por "nextep:"`);
    if (typeof v !== 'string' || v.length === 0) out.push(`tags.${k}: el valor debe ser un string no vacio`);
  }
  return out;
}
