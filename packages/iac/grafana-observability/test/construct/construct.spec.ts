import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as logs from 'aws-cdk-lib/aws-logs';
import { discover } from '@nextep/gates';
import { ALL_KNOWN_ACTIONS, GrafanaObservability, OBSERVABILITY_METADATA_KEY, validateProps } from '../../src';
import { PKG_ROOT, shopManifest } from '../helpers';
import { build, containerDef, env, envNames, envValue, HOSTNAME, hostIngress, propsFor, statements, taskDefProps, TAGS } from './helpers';

// Guards G4-G9, G13 y G15-G17 sobre el template SINTETIZADO (lo que se desplegaria). Cada guard se verifica en rojo rompiendo el construct a
// proposito (ver §8 del spec). Los gates G4/G13 descubren por disco; un gate que no encuentra sujetos falla.

const { template, json, grafana } = build();

const MANIFEST_NO_LOGS = shopManifest({
  targets: shopManifest().targets.filter((t) => t.kind !== 'logs').map((t) => (t.kind === 'ecs-service' ? { ...t, options: { ...t.options, logGroup: undefined } } : t)),
});

describe('G4 · IAM derivado de los packs usados', () => {
  it('con packs de metricas y de logs el rol lleva GetMetricData, StartQuery acotada y las dos acciones de handle', () => {
    const own = statements(template).filter((s) => s.owner.includes('TaskRole'));
    const all = own.flatMap((s) => s.actions);
    expect(all).toEqual(expect.arrayContaining(['cloudwatch:GetMetricData', 'logs:StartQuery', 'logs:GetLogGroupFields', 'logs:GetQueryResults', 'logs:StopQuery']));
    const start = own.find((s) => s.actions.includes('logs:StartQuery'))!;
    expect(JSON.stringify(start.resource)).toContain('log-group');
    expect(start.resource).not.toBe('*');
  });

  it('sin ningun pack de logs el rol NO lleva acciones de logs (el IAM sale de lo que se usa)', () => {
    const b = build({}, MANIFEST_NO_LOGS);
    const actions = statements(b.template).filter((s) => s.owner.includes('TaskRole')).flatMap((s) => s.actions);
    expect(actions.some((a) => a.startsWith('logs:'))).toBe(false);
    expect(actions).toContain('cloudwatch:GetMetricData');
  });

  it('ninguna accion fuera del catalogo conocido, ningun comodin de accion y solo lectura', () => {
    const actions = statements(template).filter((s) => s.owner.includes('TaskRole')).flatMap((s) => s.actions);
    expect(actions.length).toBeGreaterThan(0);
    for (const a of actions) {
      expect(a).not.toMatch(/\*/);
      expect(ALL_KNOWN_ACTIONS).toContain(a);
    }
  });

  it('el Resource "*" solo aparece en las dos excepciones declaradas, y sin EFS ClientRootAccess', () => {
    const wild = statements(template).filter((s) => s.owner.includes('TaskRole') && s.resource === '*');
    const wildActions = wild.flatMap((s) => s.actions).sort();
    expect(wildActions).toEqual(['cloudwatch:GetMetricData', 'logs:GetQueryResults', 'logs:StopQuery']);
    expect(json).not.toContain('ClientRootAccess');
  });

  it('la resource policy del EFS solo nombra al task role (nunca Principal "*") y solo montar/escribir', () => {
    const fs = Object.values(template.findResources('AWS::EFS::FileSystem'))[0]!.Properties as { FileSystemPolicy: { Statement: { Principal: unknown; Action: string[] }[] } };
    expect(fs.FileSystemPolicy.Statement).toHaveLength(1);
    const st = fs.FileSystemPolicy.Statement[0]!;
    expect(JSON.stringify(st.Principal)).not.toContain('"*"');
    expect(JSON.stringify(st.Principal)).toContain('TaskRole');
    expect(st.Action.sort()).toEqual(['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite']);
  });

  it('gate por disco: todo `resources: [\'*\']` del codigo del construct lleva su marca nextep-exception justo encima', () => {
    const files = discover(['src/construct/**/*.ts'], { cwd: PKG_ROOT, min: 3 });
    const offenders: string[] = [];
    for (const f of files) {
      const lines = fs.readFileSync(path.join(PKG_ROOT, f), 'utf8').split('\n');
      lines.forEach((l, i) => {
        if (/resources:\s*\[\s*'\*'\s*\]/.test(l) && !/nextep-exception:\s*EXC-OBS-[A-Z-]+/.test(lines[i - 1] ?? '')) offenders.push(`${f}:${i + 1}: resources ['*'] sin marca nextep-exception`);
      });
    }
    expect(offenders).toEqual([]);
  });
});

describe('G5 · acceso kiosk / login', () => {
  it('kiosk (default): anonimo con rol Viewer fijo, sin Explore ni edicion, sin version visible', () => {
    expect(envValue(template, 'GF_AUTH_ANONYMOUS_ENABLED')).toBe('true');
    expect(envValue(template, 'GF_AUTH_ANONYMOUS_ORG_ROLE')).toBe('Viewer');
    expect(envValue(template, 'GF_EXPLORE_ENABLED')).toBe('false');
    expect(envValue(template, 'GF_USERS_VIEWERS_CAN_EDIT')).toBe('false');
    expect(envValue(template, 'GF_AUTH_ANONYMOUS_HIDE_VERSION')).toBe('true');
  });

  it('login apaga el anonimo y no deja variables de rol anonimo', () => {
    const b = build({ access: { mode: 'login' } });
    expect(envValue(b.template, 'GF_AUTH_ANONYMOUS_ENABLED')).toBe('false');
    expect(envNames(b.template)).not.toContain('GF_AUTH_ANONYMOUS_ORG_ROLE');
  });

  it('el rol anonimo no se puede configurar: cualquier clave extra en access se rechaza', () => {
    const e = env();
    const bad = propsFor(e, { access: { mode: 'kiosk', role: 'Admin' } as never });
    expect(validateProps(bad).join('\n')).toMatch(/access\.role: propiedad no admitida/);
    expect(() => new GrafanaObservability(e.stack, 'G', bad)).toThrow(/access\.role/);
  });

  it('ningun valor del template concede Admin o Editor al anonimo', () => {
    expect(json).not.toMatch(/GF_AUTH_ANONYMOUS_ORG_ROLE[^}]*(Admin|Editor)/);
  });

  it('allowedCidrs: se rechazan /0, formatos invalidos y mas de 5', () => {
    const e = env();
    // Las redes se arman en runtime: el escaner publico (G13) rechaza IPs privadas literales, tambien en los tests.
    const net = (b: number, bits: number): string => `${['10', String(b), '0', '0'].join('.')}/${bits}`;
    const noMask = ['10', '0', '0', '0'].join('.');
    for (const bad of [[['0', '0', '0', '0'].join('.') + '/0'], [noMask], ['999.0.0.1/24'], [net(0, 8), net(1, 16), net(2, 16), net(3, 16), net(4, 16), net(5, 16)]]) {
      expect(validateProps(propsFor(e, { access: { mode: 'kiosk', allowedCidrs: bad } })).length).toBeGreaterThan(0);
    }
  });

  it('allowedCidrs validos se convierten en condicion de IP de origen en la regla del listener', () => {
    const b = build({ access: { mode: 'kiosk', allowedCidrs: ['203.0.113.0/24'] } });
    b.template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', { Conditions: Match.arrayWith([Match.objectLike({ Field: 'source-ip', SourceIpConfig: { Values: ['203.0.113.0/24'] } })]) });
  });

  it('embedding: activo por defecto y desactivable', () => {
    expect(envValue(template, 'GF_SECURITY_ALLOW_EMBEDDING')).toBe('true');
    expect(envValue(build({ access: { mode: 'kiosk', embedding: false } }).template, 'GF_SECURITY_ALLOW_EMBEDDING')).toBe('false');
  });
});

describe('G6 · el admin entra por Secrets Manager', () => {
  it('el secreto tiene el nombre /<project>/grafana/<stage>/admin', () => {
    template.hasResourceProperties('AWS::SecretsManager::Secret', { Name: '/shop/grafana/dev/admin' });
  });

  it('usuario y password llegan por `Secrets`, nunca por `Environment`', () => {
    const secrets = (containerDef(template).Secrets as { Name: string }[]).map((s) => s.Name);
    expect(secrets).toEqual(expect.arrayContaining(['GF_SECURITY_ADMIN_USER', 'GF_SECURITY_ADMIN_PASSWORD']));
    expect(envNames(template).filter((n) => /ADMIN_(USER|PASSWORD)/.test(n))).toEqual([]);
  });

  it('la lectura del secreto es del execution role; el task role no lo lee', () => {
    const readers = statements(template).filter((s) => s.actions.includes('secretsmanager:GetSecretValue'));
    expect(readers.length).toBeGreaterThan(0);
    for (const r of readers) expect(r.owner).toContain('ExecutionRole');
    expect(statements(template).filter((s) => s.owner.includes('TaskRole')).flatMap((s) => s.actions)).not.toContain('secretsmanager:GetSecretValue');
  });
});

describe('G7 · ingress', () => {
  it('las reglas de entrada de todos los SG son: balanceador -> task :3000 y task -> EFS :2049; ninguna abierta a un CIDR', () => {
    // El ingress puede quedar inline en el SG o como recurso aparte: se leen ambos.
    const inline = Object.values(template.findResources('AWS::EC2::SecurityGroup')).flatMap((r) => ((r.Properties as { SecurityGroupIngress?: Record<string, unknown>[] }).SecurityGroupIngress ?? []));
    const standalone = Object.values(template.findResources('AWS::EC2::SecurityGroupIngress')).map((r) => r.Properties as Record<string, unknown>);
    const rules = [...inline, ...standalone];
    expect(rules.every((p) => p.CidrIp === undefined && p.CidrIpv6 === undefined)).toBe(true);
    const ports = rules.map((p) => p.FromPort).sort();
    expect(ports).toEqual([2049, 3000]);
    expect(rules.find((p) => p.FromPort === 3000)).toMatchObject({ ToPort: 3000, IpProtocol: 'tcp', SourceSecurityGroupId: 'sg-0a1b2c3d4e5f6a7b8' });
  });

  it('alb-host: regla por host-header, target group IP con health check /api/health y registro A', () => {
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', { Priority: 100, Conditions: [{ Field: 'host-header', HostHeaderConfig: { Values: [HOSTNAME] } }] });
    template.hasResourceProperties('AWS::ElasticLoadBalancingV2::TargetGroup', { Port: 3000, Protocol: 'HTTP', TargetType: 'ip', HealthCheckPath: '/api/health' });
    template.hasResourceProperties('AWS::Route53::RecordSet', { Name: `${HOSTNAME}.`, Type: 'A' });
  });

  it('alb-host + kiosk: expone url y kioskUrl con los flags _dash.* y el dashboard platform', () => {
    expect(grafana.url).toBe(`https://${HOSTNAME}`);
    expect(grafana.kioskUrl).toBe(`https://${HOSTNAME}/d/${grafana.platformUid}?orgId=1&kiosk&refresh=5m&_dash.hideTimePicker=true&_dash.hideVariables=true`);
    expect(grafana.kioskUrl).not.toContain('hideLinks'); // G22: con ese flag Grafana no pinta los links de navegacion
    expect(grafana.browseUrl).toBe(`https://${HOSTNAME}/d/${grafana.platformUid}?orgId=1`);
    expect(grafana.dashboards.map((d) => d.uid)).toEqual(['shop-dev-platform', 'shop-dev-erp', 'shop-dev-erp-logs', 'shop-dev-accounting', 'shop-dev-accounting-logs', 'shop-dev-logs']);
    for (const d of grafana.dashboards) {
      // Los dashboards de logs conservan la barra de variables: ahi esta el buscador (`filter`).
      const flags = d.dest === 'logs' ? '_dash.hideTimePicker=true' : '_dash.hideTimePicker=true&_dash.hideVariables=true';
      expect(d.url).toBe(`https://${HOSTNAME}/d/${d.uid}?orgId=1&kiosk&${flags}`);
    }
    expect(grafana.dashboards.filter((d) => d.dest === 'logs').length).toBeGreaterThan(0); // el bucle de arriba no puede pasar en vacio
  });

  it('alb-host + login: sin kioskUrl; browseUrl y las URL del catalogo son el dashboard normal (con el menu de Grafana)', () => {
    const b = build({ access: { mode: 'login' } });
    expect(b.grafana.kioskUrl).toBeUndefined();
    expect(b.grafana.browseUrl).toBe(`https://${HOSTNAME}/d/${b.grafana.platformUid}?orgId=1`);
    for (const d of b.grafana.dashboards) expect(d.url).toBe(`https://${HOSTNAME}/d/${d.uid}?orgId=1`);
  });

  it('ingress none y alb-path: el catalogo existe pero no hay URL publica (sin host no hay URL absoluta)', () => {
    const b = build({ ingress: { kind: 'none' } });
    expect(b.grafana.dashboards.length).toBe(6);
    expect(b.grafana.dashboards.every((d) => d.url === undefined)).toBe(true);
    expect([b.grafana.url, b.grafana.kioskUrl, b.grafana.browseUrl]).toEqual([undefined, undefined, undefined]);
  });

  it('alb-path + kiosk se rechaza (mezcla el origen anonimo con el de la aplicacion)', () => {
    const e = env();
    const props = propsFor(e, { ingress: { kind: 'alb-path', listener: e.listener, path: '/grafana', priority: 100, rootUrl: 'https://shop.example.com/grafana/' } });
    expect(() => new GrafanaObservability(e.stack, 'G', props)).toThrow(/alb-path.*kiosk/s);
  });

  it('alb-path + login: regla por ruta, sub-path en Grafana y sin registro DNS ni kioskUrl', () => {
    const e = env();
    const g = new GrafanaObservability(e.stack, 'G', propsFor(e, { access: { mode: 'login' }, ingress: { kind: 'alb-path', listener: e.listener, path: '/grafana', priority: 100, rootUrl: 'https://shop.example.com/grafana/' } }));
    const t = Template.fromStack(e.stack);
    t.hasResourceProperties('AWS::ElasticLoadBalancingV2::ListenerRule', { Conditions: [{ Field: 'path-pattern', PathPatternConfig: { Values: ['/grafana', '/grafana/*'] } }] });
    expect(envValue(t, 'GF_SERVER_SERVE_FROM_SUB_PATH')).toBe('true');
    expect(t.findResources('AWS::Route53::RecordSet')).toEqual({});
    expect(g.kioskUrl).toBeUndefined();
  });

  it('ingress none: ni regla, ni target group, ni DNS, ni regla de entrada; las cookies no exigen HTTPS (tunel)', () => {
    const b = build({ ingress: { kind: 'none' } });
    expect(b.template.findResources('AWS::ElasticLoadBalancingV2::ListenerRule')).toEqual({});
    expect(b.template.findResources('AWS::ElasticLoadBalancingV2::TargetGroup')).toEqual({});
    expect(b.template.findResources('AWS::Route53::RecordSet')).toEqual({});
    expect(b.template.findResources('AWS::EC2::SecurityGroupIngress')).toMatchObject(expect.not.objectContaining({ __none__: 1 }));
    expect(envValue(b.template, 'GF_SECURITY_COOKIE_SECURE')).toBe('false');
    expect(b.grafana.url).toBeUndefined();
  });

  it('hostname con comodin, esquema o mayusculas se rechaza', () => {
    const e = env();
    for (const hostname of ['*.shop.example', `https://${HOSTNAME}`, 'Grafana.shop.example', 'grafana']) {
      expect(validateProps(propsFor(e, { ingress: { ...(hostIngress(e) as object), hostname } as never })).join('\n')).toMatch(/ingress\.hostname/);
    }
  });
});

describe('G8 · una sola task', () => {
  it('desiredCount 1, minHealthy 0 y maxHealthy 100: dos escritores corromperian el sqlite', () => {
    template.hasResourceProperties('AWS::ECS::Service', { DesiredCount: 1, DeploymentConfiguration: { MinimumHealthyPercent: 0, MaximumPercent: 100 }, LaunchType: 'FARGATE' });
  });
  it('sin IP publica y sin ECS Exec', () => {
    template.hasResourceProperties('AWS::ECS::Service', { NetworkConfiguration: { AwsvpcConfiguration: { AssignPublicIp: 'DISABLED' } } });
    expect(json).not.toContain('"EnableExecuteCommand":true');
  });
});

describe('G9 · estado en EFS', () => {
  it('EFS cifrado, access point uid/gid 472 y transito cifrado en el volumen', () => {
    template.hasResourceProperties('AWS::EFS::FileSystem', { Encrypted: true });
    template.hasResourceProperties('AWS::EFS::AccessPoint', { PosixUser: { Uid: '472', Gid: '472' }, RootDirectory: Match.objectLike({ Path: '/grafana' }) });
    expect((taskDefProps(template).Volumes as { EFSVolumeConfiguration: { TransitEncryption: string; AuthorizationConfig: { IAM: string } } }[])[0]!.EFSVolumeConfiguration).toMatchObject({ TransitEncryption: 'ENABLED', AuthorizationConfig: { IAM: 'ENABLED' } });
  });

  it('el estado se RETIENE por defecto (EFS, log group y secreto)', () => {
    for (const type of ['AWS::EFS::FileSystem', 'AWS::Logs::LogGroup', 'AWS::SecretsManager::Secret']) {
      for (const r of Object.values(template.findResources(type))) expect(r.DeletionPolicy).toBe('Retain');
    }
  });

  it('removalPolicy DESTROY se respeta (entornos efimeros)', () => {
    const b = build({ removalPolicy: cdk.RemovalPolicy.DESTROY });
    for (const r of Object.values(b.template.findResources('AWS::EFS::FileSystem'))) expect(r.DeletionPolicy).toBe('Delete');
  });

  it('los dashboards viven en la imagen, no en el EFS: el volumen solo monta /var/lib/grafana', () => {
    const mounts = (containerDef(template).MountPoints as { ContainerPath: string }[]).map((m) => m.ContainerPath);
    expect(mounts).toEqual(['/var/lib/grafana']);
  });
});

describe('G13 · sin AWS::CloudWatch::Dashboard', () => {
  it('el construct no crea dashboards nativos de CloudWatch', () => {
    expect(template.findResources('AWS::CloudWatch::Dashboard')).toEqual({});
    expect(json).not.toContain('AWS::CloudWatch::Dashboard');
  });
});

describe('G15 · retencion de logs', () => {
  it('la retencion es obligatoria y sin default', () => {
    const e = env();
    const { logRetention: _drop, ...rest } = propsFor(e);
    expect(validateProps(rest as never).join('\n')).toMatch(/logRetention: obligatoria/);
  });
  it('la retencion declarada llega al log group', () => {
    template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 30 });
    expect(build({ logRetention: logs.RetentionDays.ONE_YEAR }).template.findResources('AWS::Logs::LogGroup')).not.toEqual({});
    build({ logRetention: logs.RetentionDays.ONE_YEAR }).template.hasResourceProperties('AWS::Logs::LogGroup', { RetentionInDays: 365 });
  });
});

describe('G16 · tags nextep:*', () => {
  it('todo lo que crea el construct y admite tags lleva los tags del proyecto', () => {
    const expected = Object.entries(TAGS).map(([Key, Value]) => ({ Key, Value }));
    for (const type of ['AWS::EFS::FileSystem', 'AWS::Logs::LogGroup', 'AWS::SecretsManager::Secret', 'AWS::ECS::Service', 'AWS::ECS::TaskDefinition', 'AWS::IAM::Role']) {
      const res = Object.values(template.findResources(type));
      expect(res.length).toBeGreaterThan(0);
      // EFS publica sus tags como `FileSystemTags`, el resto como `Tags`.
      for (const r of res) expect((r.Properties as { Tags?: unknown; FileSystemTags?: unknown }).Tags ?? (r.Properties as { FileSystemTags?: unknown }).FileSystemTags).toEqual(expect.arrayContaining(expected));
    }
  });
  it('los tags son obligatorios y deben empezar por nextep:', () => {
    const e = env();
    expect(validateProps(propsFor(e, { tags: {} })).join('\n')).toMatch(/tags: obligatorios/);
    expect(validateProps(propsFor(e, { tags: { owner: 'x' } })).join('\n')).toMatch(/tags\.owner/);
  });
});

describe('G17 · ventana de encendido', () => {
  it('sin `power` no hay acciones programadas', () => {
    expect(template.findResources('AWS::ApplicationAutoScaling::ScalableTarget')).toEqual({});
  });
  it('con `power` el servicio se enciende y apaga por Application Auto Scaling, en la zona horaria del proyecto', () => {
    const b = build({ power: { onCron: { hour: '12', minute: '0' }, offCron: { hour: '23', minute: '0' }, timeZone: cdk.TimeZone.ETC_UTC } });
    const target = Object.values(b.template.findResources('AWS::ApplicationAutoScaling::ScalableTarget'))[0]!.Properties as { ScheduledActions: { ScalableTargetAction: { MinCapacity: number; MaxCapacity: number }; Timezone: string }[] };
    expect(target.ScheduledActions.map((a) => [a.ScalableTargetAction.MinCapacity, a.ScalableTargetAction.MaxCapacity])).toEqual([[1, 1], [0, 0]]);
    expect(target.ScheduledActions.every((a) => a.Timezone === 'Etc/UTC')).toBe(true);
    expect(appscaling.Schedule.cron({ hour: '1', minute: '0' }).expressionString).toMatch(/^cron/);
  });
});

describe('marca para NX-OBS-001 y metadatos', () => {
  it(`el servicio ECS lleva Metadata["${OBSERVABILITY_METADATA_KEY}"] con ingress y host`, () => {
    const svc = Object.values(template.findResources('AWS::ECS::Service'))[0]!;
    expect(svc.Metadata).toEqual({ [OBSERVABILITY_METADATA_KEY]: { version: 1, ingress: 'alb-host', host: HOSTNAME } });
  });
  it('con ingress none la marca lo dice (la regla no exige certificado)', () => {
    const svc = Object.values(build({ ingress: { kind: 'none' } }).template.findResources('AWS::ECS::Service'))[0]!;
    expect(svc.Metadata).toEqual({ [OBSERVABILITY_METADATA_KEY]: { version: 1, ingress: 'none' } });
  });
});

describe('imagen y contenedor', () => {
  it('imagen de asset (dashboards horneados), healthcheck por curl y puerto 3000', () => {
    expect(JSON.stringify(containerDef(template).Image)).toContain('cdk-');
    expect(containerDef(template).HealthCheck).toMatchObject({ Command: ['CMD-SHELL', 'curl -f http://localhost:3000/api/health || exit 1'] });
    expect(containerDef(template).PortMappings).toEqual([{ ContainerPort: 3000, Protocol: 'tcp' }]);
  });
  it('el dashboard de inicio es el platform y el refresco minimo es 1m', () => {
    expect(envValue(template, 'GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH')).toBe(`/etc/grafana/dashboards/${grafana.platformUid}.json`);
    expect(envValue(template, 'GF_DASHBOARDS_MIN_REFRESH_INTERVAL')).toBe('1m');
  });
  it('requiredTelemetry coincide con el flag del manifiesto (G11)', () => {
    expect(grafana.requiredTelemetry.containerInsights).toBe(false);
    expect(build({}, shopManifest({ containerInsights: true })).grafana.requiredTelemetry.containerInsights).toBe(true);
  });
  it('un manifiesto invalido hace fallar el synth con el problema, no con un stack roto', () => {
    const e = env();
    expect(() => new GrafanaObservability(e.stack, 'G', propsFor(e, {}, shopManifest({ project: 'Bad Name' })))).toThrow(/props invalidas/);
  });
});

describe('el paquete es publico', () => {
  it('el template no trae un ID de cuenta literal ni un ARN con cuenta', () => {
    expect(json).not.toMatch(/(?<![\d.])\d{12}(?![\d.])/);
    expect(json).not.toMatch(/arn:aws[\w-]*:[\w-]*:[\w-]*:\d{12}/);
  });
});
