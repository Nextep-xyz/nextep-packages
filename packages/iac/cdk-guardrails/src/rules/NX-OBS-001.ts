import { isObj, Located, ofType, propsOf, staticText, where } from '../cfn';
import { pointsTo, resolveTargets } from '../links';
import { Finding, Rule, StackTemplate } from '../types';

/** Clave de `Metadata` que el construct de Grafana (`@nextep/grafana-observability`) escribe en su servicio ECS. Es el contrato entre ambos. */
export const OBS_METADATA_KEY = 'nextep:observability';

const LISTENER_RULE = 'AWS::ElasticLoadBalancingV2::ListenerRule';
const LISTENER = 'AWS::ElasticLoadBalancingV2::Listener';
const LISTENER_CERT = 'AWS::ElasticLoadBalancingV2::ListenerCertificate';
const CERTIFICATE = 'AWS::CertificateManager::Certificate';
const DNS_TYPES = ['A', 'AAAA', 'CNAME'];

/** ¿`pattern` (un nombre de certificado, quizá `*.a.b`) cubre `host`? El comodín cubre UN solo nivel: `*.a.b` cubre `x.a.b`, no `x.y.a.b` ni `a.b`. */
export function covers(pattern: string, host: string): boolean {
  const p = pattern.toLowerCase().replace(/\.$/, '');
  const h = host.toLowerCase().replace(/\.$/, '');
  if (!p.startsWith('*.')) return p === h;
  const suffix = p.slice(1); // ".a.b"
  return h.endsWith(suffix) && h.length > suffix.length && !h.slice(0, h.length - suffix.length).includes('.');
}

const literal = (v: unknown): string | undefined => {
  const t = staticText(v);
  return t?.complete ? t.text : undefined;
};

/** Valores literales de una lista de strings; `undefined` si algún elemento no es un literal (un Ref, un Join). */
function literals(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.map(literal);
  return out.every((x): x is string => x !== undefined) ? out : undefined;
}

/**
 * NX-OBS-001 (aviso): todo Grafana publicado detrás del balanceador compartido es alcanzable de verdad. Sujeto: un servicio ECS con
 * `Metadata["nextep:observability"]` (lo escribe el construct de Grafana). Con `ingress: alb-host` exige tres cosas, las tres en el app:
 *  1. una `ListenerRule` que enruta el host al target group del servicio;
 *  2. que el certificado del listener de esa regla cubra el host (SAN exacto o comodín de un nivel) y que el listener sea HTTPS;
 *  3. un registro DNS para el host.
 * Con `alb-path` exige solo (1) por ruta: el host es el de la aplicación. Con `none` no hay nada que verificar.
 *
 * Existe porque el síntoma de olvidar cualquiera de las tres es el mismo y llega tarde: un Grafana sano que nadie puede abrir (un 404 del
 * balanceador, un error de certificado o un NXDOMAIN) y que solo se descubre al abrir la URL tras el deploy.
 *
 * Falla cerrado: lo que no se puede seguir (una referencia a un listener, certificado o regla que el app no declara) se reporta como «no se
 * puede comprobar», no se da por bueno.
 */
export const rule: Rule = {
  id: 'NX-OBS-001',
  title: 'Todo Grafana tras el balanceador tiene regla de listener, certificado que cubre su host y DNS',
  severity: 'warn',
  appliesTo: ['dev', 'stg', 'prod'],
  allowsException: true,
  failsClosed: true,
  check(app: StackTemplate[]) {
    const findings: Finding[] = [];
    const rules = ofType(app, LISTENER_RULE);
    for (const svc of ofType(app, 'AWS::ECS::Service')) {
      const marker = svc.res.Metadata?.[OBS_METADATA_KEY];
      if (marker === undefined) continue;
      const at = (msg: string): Finding => ({ stack: svc.stack, resource: svc.id, message: `[NX-OBS-001] ${where(svc)}: ${msg} Ver docs/rules/NX-OBS-001.md` });

      if (!isObj(marker) || marker.version !== 1 || !['alb-host', 'alb-path', 'none'].includes(String(marker.ingress))) {
        findings.push(at(`no se puede leer la marca Metadata["${OBS_METADATA_KEY}"] (se espera { version: 1, ingress: "alb-host" | "alb-path" | "none" }); no se puede comprobar su exposición.`));
        continue;
      }
      if (marker.ingress === 'none') continue;
      const host = marker.ingress === 'alb-host' ? literal(marker.host) : undefined;
      if (marker.ingress === 'alb-host' && !host) {
        findings.push(at('la marca declara ingress "alb-host" sin un host literal; no se puede comprobar su exposición.'));
        continue;
      }

      // 1. ListenerRule que enruta al target group del servicio.
      const tgs = tgsOf(app, svc);
      if (tgs.unresolved || (tgs.targets.length === 0 && tgs.declared)) {
        findings.push(at('el servicio se registra en un target group que no se puede seguir (TargetGroupArn no resuelve a un recurso del app); no se puede comprobar su ListenerRule.'));
        continue;
      }
      if (tgs.targets.length === 0) {
        findings.push(at(`declara ingress "${String(marker.ingress)}" pero no está registrado en ningún target group (LoadBalancers vacío): ningún balanceador le envía tráfico.`));
        continue;
      }
      const routing = rules.filter((r) => tgs.targets.some((tg) => pointsTo(app, r.stack, forwardTargets(r), tg)));
      if (routing.length === 0) {
        const opaque = rules.filter((r) => {
          const res = resolveTargets(app, r.stack, forwardTargets(r));
          return res.targets.length === 0 || res.unresolved;
        });
        findings.push(
          at(
            opaque.length
              ? `ninguna ListenerRule referencia su target group y no se puede comprobar si la de ${opaque.map((r) => `${r.stack}/${r.id}`).join(', ')} es la suya (TargetGroupArn no resuelve a un recurso del app).`
              : `ninguna AWS::ElasticLoadBalancingV2::ListenerRule enruta tráfico a su target group: el balanceador responderá 404 en ${marker.ingress === 'alb-host' ? host : 'su ruta'}.`,
          ),
        );
        continue;
      }
      if (marker.ingress === 'alb-path') continue; // por ruta: el host y el certificado son los de la aplicación

      // La regla debe enrutar POR EL HOST declarado (no solo hacia el servicio).
      const routed = routing.filter((r) => hostsOf(r)?.some((h) => covers(h, host as string)) ?? false);
      const dynamic = routing.filter((r) => hostsOf(r) === undefined);
      if (routed.length === 0) {
        findings.push(
          at(
            dynamic.length
              ? `no se puede comprobar si la ListenerRule ${dynamic.map((r) => `${r.stack}/${r.id}`).join(', ')} enruta el host ${host} (su condición host-header no es un literal).`
              : `la ListenerRule que lo enruta (${routing.map((r) => `${r.stack}/${r.id}`).join(', ')}) no tiene una condición host-header para ${host}: el host declarado en la marca no llega al servicio.`,
          ),
        );
        continue;
      }

      // 2. Certificado del listener de esa regla.
      for (const lr of routed) findings.push(...certificateProblems(app, lr, host as string).map(at));

      // 3. DNS.
      const dns = dnsProblem(app, host as string);
      if (dns) findings.push(at(dns));
    }
    return findings;
  },
};

/** Target groups a los que apunta el servicio (`LoadBalancers[].TargetGroupArn`). */
function tgsOf(app: StackTemplate[], svc: Located): { targets: Located[]; unresolved: boolean; declared: boolean } {
  const lbs = propsOf(svc.res).LoadBalancers;
  if (lbs === undefined) return { targets: [], unresolved: false, declared: false };
  if (!Array.isArray(lbs)) return { targets: [], unresolved: true, declared: true };
  const found = new Map<string, Located>();
  let unresolved = false;
  for (const lb of lbs) {
    const r = resolveTargets(app, svc.stack, isObj(lb) ? lb.TargetGroupArn : undefined);
    for (const t of r.targets) if (t.res.Type === 'AWS::ElasticLoadBalancingV2::TargetGroup') found.set(`${t.stack}\u0001${t.id}`, t);
    if (r.unresolved || r.targets.length === 0) unresolved = true;
  }
  return { targets: [...found.values()], unresolved: unresolved && found.size === 0, declared: lbs.length > 0 };
}

/** Todo lo que una regla de listener «reenvía»: los TargetGroupArn de sus acciones. */
function forwardTargets(r: Located): unknown[] {
  const actions = propsOf(r.res).Actions;
  if (!Array.isArray(actions)) return [];
  return actions.flatMap((a) => {
    if (!isObj(a)) return [];
    const fwd = isObj(a.ForwardConfig) && Array.isArray(a.ForwardConfig.TargetGroups) ? a.ForwardConfig.TargetGroups.map((t) => (isObj(t) ? t.TargetGroupArn : undefined)) : [];
    return [a.TargetGroupArn, ...fwd].filter((x) => x !== undefined);
  });
}

/** Hosts de las condiciones `host-header` de la regla; `undefined` si alguna no es un literal; `[]` si no hay condición de host. */
function hostsOf(r: Located): string[] | undefined {
  const conds = propsOf(r.res).Conditions;
  if (!Array.isArray(conds)) return undefined;
  const out: string[] = [];
  for (const c of conds) {
    if (!isObj(c) || c.Field !== 'host-header') continue;
    const values = literals(isObj(c.HostHeaderConfig) ? c.HostHeaderConfig.Values : c.Values);
    if (!values) return undefined;
    out.push(...values);
  }
  return out;
}

/** Problemas del listener de la regla `lr` respecto de `host`: protocolo y certificado. */
function certificateProblems(app: StackTemplate[], lr: Located, host: string): string[] {
  const ln = resolveTargets(app, lr.stack, propsOf(lr.res).ListenerArn);
  const listeners = ln.targets.filter((t) => t.res.Type === LISTENER);
  if (listeners.length === 0 || ln.unresolved) {
    return [`no se puede comprobar el certificado: el ListenerArn de ${lr.stack}/${lr.id} no resuelve a un listener del app (¿importado por ARN?).`];
  }
  const out: string[] = [];
  for (const l of listeners) {
    const p = propsOf(l.res);
    if (p.Protocol !== undefined && literal(p.Protocol) !== 'HTTPS') {
      out.push(`el listener ${l.stack}/${l.id} no es HTTPS (Protocol ${JSON.stringify(literal(p.Protocol) ?? '?')}): el kiosco exige cookies seguras y ${host} no se serviría con TLS.`);
      continue;
    }
    // Certificados: los del listener y los de `ListenerCertificate` que lo referencian.
    const arns: unknown[] = [];
    if (Array.isArray(p.Certificates)) for (const c of p.Certificates) if (isObj(c)) arns.push(c.CertificateArn);
    for (const lc of ofType(app, LISTENER_CERT)) {
      if (!pointsTo(app, lc.stack, propsOf(lc.res).ListenerArn, l)) continue;
      const certs = propsOf(lc.res).Certificates;
      if (Array.isArray(certs)) for (const c of certs) if (isObj(c)) arns.push(c.CertificateArn);
    }
    const names: string[] = [];
    let opaque = false;
    const certs: Located[] = [];
    for (const arn of arns) {
      const r = resolveTargets(app, l.stack, arn);
      const cs = r.targets.filter((t) => t.res.Type === CERTIFICATE);
      certs.push(...cs);
      if (r.unresolved || cs.length === 0) opaque = true;
    }
    for (const c of certs) {
      const cp = propsOf(c.res);
      const dn = literal(cp.DomainName);
      const sans = cp.SubjectAlternativeNames === undefined ? [] : literals(cp.SubjectAlternativeNames);
      if (dn === undefined || sans === undefined) {
        opaque = true;
        continue;
      }
      names.push(dn, ...sans);
    }
    if (names.some((n) => covers(n, host))) continue;
    const at = `${l.stack}/${l.id}`;
    if (opaque) out.push(`no se puede comprobar si un certificado de ${at} cubre ${host} (un certificado se importa por ARN o su dominio no es un literal).`);
    else if (arns.length === 0) out.push(`el listener ${at} no tiene ningún certificado: ${host} no se serviría con TLS válido.`);
    else out.push(`ningún certificado de ${at} cubre ${host} (cubren: ${names.join(', ') || 'nada'}). Agregue ${host} o un comodín de un solo nivel a los SAN del certificado; el comodín no cubre dos niveles.`);
  }
  return out;
}

/** ¿Existe un registro DNS (A, AAAA o CNAME) para `host` en el app? Devuelve el problema, o `undefined`. */
function dnsProblem(app: StackTemplate[], host: string): string | undefined {
  const records: { name: unknown; type: unknown }[] = [];
  for (const r of ofType(app, 'AWS::Route53::RecordSet')) records.push({ name: propsOf(r.res).Name, type: propsOf(r.res).Type });
  for (const g of ofType(app, 'AWS::Route53::RecordSetGroup')) {
    const sets = propsOf(g.res).RecordSets;
    if (Array.isArray(sets)) for (const s of sets) if (isObj(s)) records.push({ name: s.Name, type: s.Type });
  }
  let opaque = false;
  for (const { name, type } of records) {
    const n = literal(name);
    const t = literal(type);
    if (n === undefined || t === undefined) {
      opaque = true;
      continue;
    }
    if (DNS_TYPES.includes(t) && n.toLowerCase().replace(/\.$/, '') === host.toLowerCase()) return undefined;
  }
  if (opaque) return `no se puede comprobar si hay un registro DNS para ${host} (algún AWS::Route53::RecordSet tiene Name o Type que no es un literal).`;
  return `no hay ningún registro DNS (A, AAAA o CNAME) para ${host} en el app: la URL no resolverá. Declárelo en este app o, si vive en otro, declare la excepción con motivo, dueño y caducidad.`;
}
