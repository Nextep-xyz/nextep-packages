import type { Stage } from '@guardrails/src/types';
import { covers } from '@guardrails/src/rules/NX-OBS-001';
import { entry, evalAll, msgs, oneStack, R, run, stack } from '@guardrails/test/helpers';
import type { CfnResource } from '@guardrails/src/types';

// Bordes de NX-OBS-001 que los fixtures no cubren: ausencia de regla, SAN exacto vs comodín (un nivel / dos niveles), certificado no
// adjunto al listener, DNS, `ingress: none`, referencias que no se pueden seguir y excepciones.

const HOST = 'grafana.shop.example.com';
const KEY = 'nextep:observability';

const service = (marker: unknown = { version: 1, ingress: 'alb-host', host: HOST }, props: Record<string, unknown> = {}): CfnResource =>
  R('AWS::ECS::Service', { LoadBalancers: [{ ContainerName: 'grafana', ContainerPort: 3000, TargetGroupArn: { Ref: 'Tg' } }], ...props }, { Metadata: { [KEY]: marker } });
const tg = (): CfnResource => R('AWS::ElasticLoadBalancingV2::TargetGroup', { Port: 3000, Protocol: 'HTTP', TargetType: 'ip' });
const lrule = (over: Record<string, unknown> = {}): CfnResource =>
  R('AWS::ElasticLoadBalancingV2::ListenerRule', {
    Priority: 100,
    ListenerArn: { Ref: 'Https' },
    Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [HOST] } }],
    Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg' } }],
    ...over,
  });
const cert = (domain: unknown = 'shop.example.com', sans: unknown = ['*.shop.example.com']): CfnResource => R('AWS::CertificateManager::Certificate', { DomainName: domain, SubjectAlternativeNames: sans });
const listener = (over: Record<string, unknown> = {}): CfnResource =>
  R('AWS::ElasticLoadBalancingV2::Listener', { Port: 443, Protocol: 'HTTPS', Certificates: [{ CertificateArn: { Ref: 'Cert' } }], DefaultActions: [], ...over });
const dns = (name: unknown = `${HOST}.`, type: unknown = 'A'): CfnResource => R('AWS::Route53::RecordSet', { Name: name, Type: type });

/** Un app sano de un solo stack; cada test cambia UNA pieza. */
const healthy = (over: Record<string, CfnResource | undefined> = {}): Record<string, CfnResource> => {
  const all: Record<string, CfnResource | undefined> = { Svc: service(), Tg: tg(), Rule: lrule(), Https: listener(), Cert: cert(), Dns: dns(), ...over };
  return Object.fromEntries(Object.entries(all).filter(([, v]) => v !== undefined)) as Record<string, CfnResource>;
};
const app = (over: Record<string, CfnResource | undefined> = {}) => oneStack('Edge', healthy(over));

describe('covers(): SAN exacto y comodín de un nivel', () => {
  it.each([
    ['grafana.shop.example.com', 'grafana.shop.example.com', true],
    ['GRAFANA.shop.example.com', 'grafana.shop.example.com.', true],
    ['*.shop.example.com', 'grafana.shop.example.com', true],
    ['*.shop.example.com', 'a.b.shop.example.com', false], // dos niveles
    ['*.shop.example.com', 'shop.example.com', false], // el apex no
    ['*.shop.example.com', 'grafana.other.example.com', false],
    ['shop.example.com', 'grafana.shop.example.com', false], // un SAN exacto no cubre sus hijos
    ['*.example.com', 'grafana.shop.example.com', false], // otro nivel arriba: dos niveles
  ])('%s cubre %s → %s', (pattern, host, expected) => {
    expect(covers(pattern, host)).toBe(expected);
  });
});

describe('NX-OBS-001: sujeto y severidad', () => {
  it('un app sano no produce nada', () => {
    expect(run(app(), 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('es un aviso (warn) y corre en dev, stg y prod; en shared no', () => {
    const broken = app({ Dns: undefined });
    for (const st of ['dev', 'stg', 'prod'] as Stage[]) {
      const v = evalAll(broken, st).filter((x) => x.ruleId === 'NX-OBS-001');
      expect(v).toHaveLength(1);
      expect(v[0]!.severity).toBe('warn');
    }
    expect(run(broken, 'shared', 'NX-OBS-001')).toEqual([]);
  });

  it('un servicio ECS sin la marca no es sujeto (aunque no tenga nada de lo demás)', () => {
    expect(run(oneStack('Edge', { Svc: R('AWS::ECS::Service', { LoadBalancers: [] }) }), 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('ingress none no produce hallazgos aunque no haya regla, certificado ni DNS', () => {
    const none = oneStack('Edge', { Svc: service({ version: 1, ingress: 'none' }, { LoadBalancers: [] }) });
    expect(run(none, 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('una marca ilegible, de otra versión o con ingress desconocido avisa (falla cerrado)', () => {
    for (const marker of ['x', { version: 2, ingress: 'alb-host', host: HOST }, { version: 1, ingress: 'tunnel' }, { version: 1, ingress: 'alb-host' }]) {
      const out = run(app({ Svc: service(marker) }), 'dev', 'NX-OBS-001');
      expect(out).toEqual(['Edge/Svc']);
    }
  });
});

describe('NX-OBS-001: ListenerRule', () => {
  it('sin ninguna ListenerRule hacia su target group: avisa del 404', () => {
    const a = app({ Rule: undefined });
    expect(run(a, 'dev', 'NX-OBS-001')).toEqual(['Edge/Svc']);
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/ninguna AWS::ElasticLoadBalancingV2::ListenerRule enruta tráfico a su target group/);
  });

  it('una regla hacia OTRO target group no cuenta', () => {
    const a = app({ Tg2: tg(), Rule: lrule({ Actions: [{ Type: 'forward', TargetGroupArn: { Ref: 'Tg2' } }] }) });
    expect(run(a, 'dev', 'NX-OBS-001')).toEqual(['Edge/Svc']);
  });

  it('la regla hacia el target group pero con otro host: avisa que el host no llega', () => {
    const a = app({ Rule: lrule({ Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['otro.shop.example.com'] } }] }) });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no tiene una condición host-header para grafana\.shop\.example\.com/);
  });

  it('el reenvío por ForwardConfig también cuenta', () => {
    const a = app({ Rule: lrule({ Actions: [{ Type: 'forward', ForwardConfig: { TargetGroups: [{ TargetGroupArn: { Ref: 'Tg' } }] } }] }) });
    expect(run(a, 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('una regla con TargetGroupArn literal hace que el mensaje nombre la regla dudosa (falla cerrado)', () => {
    const a = app({ Rule: undefined, Dudosa: lrule({ Actions: [{ Type: 'forward', TargetGroupArn: 'arn:aws:elasticloadbalancing:us-east-2:<ACCOUNT>:targetgroup/x/y' }] }) });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no se puede comprobar si la de Edge\/Dudosa es la suya/);
  });

  it('un servicio sin LoadBalancers avisa que ningún balanceador le envía tráfico', () => {
    expect(msgs(app({ Svc: service(undefined, { LoadBalancers: [] }) }), 'dev', 'NX-OBS-001')).toMatch(/no está registrado en ningún target group/);
  });

  it('una condición host-header que no es un literal no se da por buena', () => {
    const a = app({ Rule: lrule({ Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [{ Ref: 'Dyn' }] } }] }) });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no se puede comprobar si la ListenerRule/);
  });

  it('alb-path: basta la regla; no exige certificado ni DNS', () => {
    const marker = { version: 1, ingress: 'alb-path', path: '/grafana' };
    const sinCertNiDns = app({ Svc: service(marker), Cert: undefined, Https: listener({ Certificates: [] }), Dns: undefined });
    expect(run(sinCertNiDns, 'dev', 'NX-OBS-001')).toEqual([]);
    expect(run(app({ Svc: service(marker), Rule: undefined }), 'dev', 'NX-OBS-001')).toEqual(['Edge/Svc']);
  });
});

describe('NX-OBS-001: certificado', () => {
  it('SAN exacto del host: pasa', () => {
    expect(run(app({ Cert: cert('shop.example.com', [HOST]) }), 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('el propio DomainName del certificado puede ser el host', () => {
    expect(run(app({ Cert: cert(HOST, []) }), 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('comodín de un nivel cubre; de dos niveles no: avisa nombrando los SAN que sí hay', () => {
    expect(run(app({ Cert: cert('shop.example.com', ['*.shop.example.com']) }), 'dev', 'NX-OBS-001')).toEqual([]);
    const deep = { version: 1, ingress: 'alb-host', host: 'grafana.ops.shop.example.com' };
    const a = app({ Svc: service(deep), Rule: lrule({ Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: ['grafana.ops.shop.example.com'] } }] }), Dns: dns('grafana.ops.shop.example.com.') });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/ningún certificado de Edge\/Https cubre grafana\.ops\.shop\.example\.com \(cubren: shop\.example\.com, \*\.shop\.example\.com\)/);
  });

  it('un certificado que existe pero NO está adjunto al listener no cuenta', () => {
    const a = app({ Https: listener({ Certificates: [] }) });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no tiene ningún certificado/);
  });

  it('un certificado adjunto por ListenerCertificate cuenta', () => {
    const a = app({ Https: listener({ Certificates: [] }), Lc: R('AWS::ElasticLoadBalancingV2::ListenerCertificate', { ListenerArn: { Ref: 'Https' }, Certificates: [{ CertificateArn: { Ref: 'Cert' } }] }) });
    expect(run(a, 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('un listener HTTP avisa aunque el certificado exista', () => {
    expect(msgs(app({ Https: listener({ Protocol: 'HTTP', Port: 80 }) }), 'dev', 'NX-OBS-001')).toMatch(/no es HTTPS/);
  });

  it('certificado importado por ARN o con DomainName dinámico: no se puede comprobar (falla cerrado)', () => {
    const imported = app({ Cert: undefined, Https: listener({ Certificates: [{ CertificateArn: 'arn:aws:acm:us-east-2:<ACCOUNT>:certificate/abc' }] }) });
    expect(msgs(imported, 'dev', 'NX-OBS-001')).toMatch(/no se puede comprobar si un certificado de Edge\/Https cubre/);
    expect(msgs(app({ Cert: cert({ Ref: 'Dom' }, []) }), 'dev', 'NX-OBS-001')).toMatch(/no se puede comprobar si un certificado/);
  });

  it('un ListenerArn que no resuelve a un listener del app no se da por bueno', () => {
    const a = app({ Https: undefined, Cert: undefined, Rule: lrule({ ListenerArn: 'arn:aws:elasticloadbalancing:us-east-2:<ACCOUNT>:listener/app/x/y/z' }) });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no resuelve a un listener del app/);
  });

  it('listener y certificado en otro stack, enlazados por SSM, se siguen', () => {
    const edge = stack('Edge', {
      Cert: cert(),
      Https: listener(),
      P: R('AWS::SSM::Parameter', { Name: '/shop/dev/alb/listener-arn', Type: 'String', Value: { Ref: 'Https' } }),
    });
    const g = stack(
      'Grafana',
      { Svc: service(), Tg: tg(), Rule: lrule({ ListenerArn: { Ref: 'L' } }), Dns: dns() },
      { Parameters: { L: { Type: 'AWS::SSM::Parameter::Value<String>', Default: '/shop/dev/alb/listener-arn' } } },
    );
    expect(run([edge, g], 'dev', 'NX-OBS-001')).toEqual([]);
    // y el mismo app sin certificado que cubra, en rojo
    const bad = stack('Edge', { Cert: cert('shop.example.com', []), Https: listener(), P: edge.template.Resources!.P! });
    expect(run([bad, g], 'dev', 'NX-OBS-001')).toEqual(['Grafana/Svc']);
  });
});

describe('NX-OBS-001: DNS', () => {
  it('sin registro DNS para el host: avisa', () => {
    const a = app({ Dns: undefined });
    expect(run(a, 'dev', 'NX-OBS-001')).toEqual(['Edge/Svc']);
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no hay ningún registro DNS/);
  });

  it('un registro de otro nombre, o de otro tipo (TXT), no cuenta', () => {
    expect(run(app({ Dns: dns('otro.shop.example.com.') }), 'dev', 'NX-OBS-001')).toEqual(['Edge/Svc']);
    expect(run(app({ Dns: dns(`${HOST}.`, 'TXT') }), 'dev', 'NX-OBS-001')).toEqual(['Edge/Svc']);
  });

  it('A, AAAA y CNAME, con o sin punto final y sin importar mayúsculas, cuentan', () => {
    for (const [n, t] of [[`${HOST}.`, 'A'], [HOST, 'AAAA'], [HOST.toUpperCase(), 'CNAME']]) expect(run(app({ Dns: dns(n, t) }), 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('un RecordSetGroup con el registro cuenta', () => {
    const grp = R('AWS::Route53::RecordSetGroup', { HostedZoneId: 'Z0000000000001', RecordSets: [{ Name: `${HOST}.`, Type: 'A' }] });
    expect(run(app({ Dns: grp }), 'dev', 'NX-OBS-001')).toEqual([]);
  });

  it('un RecordSet con Name dinámico: no se puede comprobar (falla cerrado)', () => {
    const a = app({ Dns: dns({ 'Fn::Join': ['', [{ Ref: 'Sub' }, '.shop.example.com.']] }) });
    expect(msgs(a, 'dev', 'NX-OBS-001')).toMatch(/no se puede comprobar si hay un registro DNS/);
  });
});

describe('NX-OBS-001: excepciones', () => {
  const excepted = (): ReturnType<typeof app> => app({ Dns: undefined, Svc: { ...service(), Metadata: { [KEY]: { version: 1, ingress: 'alb-host', host: HOST }, 'nextep:exception': ['NX-OBS-001'] } } });

  it('admite una excepción declarada dos veces (marca + entrada vigente)', () => {
    expect(run(excepted(), 'dev', 'NX-OBS-001', { exceptions: [entry('NX-OBS-001')] })).toEqual([]);
  });

  it('la marca sin entrada, o con la entrada vencida, no levanta el aviso', () => {
    expect(run(excepted(), 'dev', 'NX-OBS-001')).toContain('Edge/Svc');
    expect(run(excepted(), 'dev', 'NX-OBS-001', { exceptions: [entry('NX-OBS-001', { expires: '2026-01-01' })] })).toContain('Edge/Svc');
  });
});

it('el mensaje nombra la regla, el stack y el recurso, y apunta al doc', () => {
  const m = msgs(app({ Dns: undefined }), 'dev', 'NX-OBS-001');
  expect(m).toContain('[NX-OBS-001]');
  expect(m).toContain('Edge/Svc');
  expect(m).toContain('docs/rules/NX-OBS-001.md');
});
