import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as efs from 'aws-cdk-lib/aws-efs';
import * as elbv2 from 'aws-cdk-lib/aws-elasticloadbalancingv2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as route53Targets from 'aws-cdk-lib/aws-route53-targets';
import * as secretsmanager from 'aws-cdk-lib/aws-secretsmanager';
import { Construct } from 'constructs';
import { OBSERVABILITY_METADATA_KEY } from '../constants';
import { browseUrl, kioskUrl } from '../navigation';
import { writeImageDir } from '../image';
import { CatalogEntry, iamNeeds, renderDashboards } from '../render';
import { kioskPath } from '../navigation';
import { RequiredTelemetry } from '../types';
import { assertValidManifest } from '../render';
import { ECS_TASKS_PRINCIPAL, statementsFor } from './iam';
import { GrafanaObservabilityProps } from './props';
import { validateProps } from './validation';

const PORT = 3000;
/** Grafana corre como uid/gid 472 en la imagen oficial: el access point de EFS lo fija. */
const GRAFANA_UID = '472';
const DATA_PATH = '/var/lib/grafana';

/** Un dashboard del catalogo con su URL absoluta (solo con ingress `alb-host`): kiosco limpio con acceso `kiosk`; con `login`, el dashboard normal. */
export type PublishedDashboard = CatalogEntry & { readonly url?: string };

/**
 * Grafana en Fargate con los dashboards generados desde el manifiesto del proyecto. Una sola task a proposito: el estado es sqlite sobre EFS y dos
 * escritores lo corrompen; un deploy corta ~1 min y se acepta.
 */
export class GrafanaObservability extends Construct {
  public readonly service: ecs.FargateService;
  public readonly taskRole: iam.IRole;
  public readonly securityGroup: ec2.SecurityGroup;
  public readonly fileSystem: efs.FileSystem;
  public readonly adminSecret: secretsmanager.Secret;
  public readonly logGroup: logs.LogGroup;
  /** ARN del secreto del admin (`/<project>/grafana/<stage>/admin`). */
  public readonly adminSecretArn: string;
  /** URL base de Grafana (`https://<host>`); indefinida con `ingress: none` o `alb-path`. */
  public readonly url?: string;
  /**
   * Lo que se abre en la pantalla: dashboard `platform` en modo kiosco limpio, con los links de navegacion visibles (sin `_dash.hideLinks`).
   * Solo con acceso `kiosk` y `alb-host`. El proyecto la publica por SSM y su FE la LEE: ningun FE construye esta URL.
   */
  public readonly kioskUrl?: string;
  /** Lo mismo, sin kiosco: Grafana con su menu y su cabecera (segunda superficie, navegable). Solo con `alb-host`. */
  public readonly browseUrl?: string;
  /** Catalogo de dashboards generados, en el orden del manifiesto (`platform` primero), con su URL absoluta cuando hay `alb-host`. */
  public readonly dashboards: readonly PublishedDashboard[];
  /** `uid` del dashboard de inicio. */
  public readonly platformUid: string;
  /** Si algun panel renderizado lee Container Insights (G11: debe coincidir con el cluster del proyecto). */
  public readonly requiredTelemetry: RequiredTelemetry;

  constructor(scope: Construct, id: string, props: GrafanaObservabilityProps) {
    super(scope, id);

    // G1 (manifiesto) y validacion de props, todo junto: un solo error con todos los problemas.
    const problems = [...(() => { try { assertValidManifest(props.manifest); return []; } catch (e) { return [(e as Error).message]; } })(), ...validateProps(props)];
    if (problems.length > 0) throw new Error(`GrafanaObservability "${id}": props invalidas:\n - ${problems.join('\n - ')}`);

    const { manifest, ingress } = props;
    const access = props.access ?? ({ mode: 'kiosk' } as const);
    const embedding = access.embedding ?? true;
    const removalPolicy = props.removalPolicy ?? cdk.RemovalPolicy.RETAIN;
    const subnets = props.vpcSubnets ?? { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS };
    const { project, stage } = manifest;

    const rendered = renderDashboards(manifest);
    this.platformUid = rendered.platformUid;
    this.dashboards = rendered.catalog;
    this.requiredTelemetry = rendered.requiredTelemetry;

    // --- Contexto de build de la imagen (D3): dashboards y provisioning dentro de la imagen, nunca en EFS ---
    const stageOutdir = cdk.Stage.of(this)?.outdir ?? process.cwd();
    const imageDir = props.imageContextDir ?? path.join(stageOutdir, 'grafana-observability', this.node.path.replace(/[^A-Za-z0-9._-]/g, '_'));
    writeImageDir(manifest, imageDir);

    // --- Secreto del admin: Secrets Manager, nunca `environment` (G6). I4: el nombre es irreversible. ---
    this.adminSecret = new secretsmanager.Secret(this, 'AdminSecret', {
      secretName: `/${project}/grafana/${stage}/admin`,
      description: `Admin de Grafana (${project} ${stage}). Solo vale en el primer arranque: el password vive en el sqlite del EFS.`,
      generateSecretString: { secretStringTemplate: JSON.stringify({ username: 'admin' }), generateStringKey: 'password', excludePunctuation: true, passwordLength: 32 },
      removalPolicy,
    });
    this.adminSecretArn = this.adminSecret.secretArn;

    // --- IAM derivado de los packs usados (G4) ---
    const taskRole = new iam.Role(this, 'TaskRole', { assumedBy: new iam.ServicePrincipal(ECS_TASKS_PRINCIPAL), description: `Grafana ${project} ${stage}: lectura de CloudWatch acotada a los packs del manifiesto` });
    for (const statement of statementsFor(this, iamNeeds(manifest))) taskRole.addToPolicy(statement);
    this.taskRole = taskRole;
    // --- Estado: EFS cifrado, transito cifrado y access point uid/gid 472 (G9). I4: renombrarlo lo recrea vacio. ---
    this.fileSystem = new efs.FileSystem(this, 'DataFileSystem', {
      vpc: props.host.vpc,
      vpcSubnets: subnets,
      encrypted: true,
      // Resource policy PROPIA: solo el task role, solo montar y escribir. Con el default de CDK, un `grant` agrega `Principal: *` con ClientRootAccess.
      // `allowAnonymousAccess: true` solo le dice a CDK que NO agregue esa sentencia; el acceso anonimo queda denegado porque la policy no lo permite.
      allowAnonymousAccess: true,
      fileSystemPolicy: new iam.PolicyDocument({
        statements: [
          new iam.PolicyStatement({
            principals: [taskRole],
            actions: ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'],
            conditions: { Bool: { 'elasticfilesystem:AccessedViaMountTarget': 'true' } },
          }),
        ],
      }),
      lifecyclePolicy: efs.LifecyclePolicy.AFTER_30_DAYS,
      removalPolicy,
    });
    this.fileSystem.grantReadWrite(taskRole); // identidad + resource policy: sin ClientRootAccess (el access point fija uid/gid)
    const accessPoint = new efs.AccessPoint(this, 'DataAccessPoint', {
      fileSystem: this.fileSystem,
      path: '/grafana',
      posixUser: { uid: GRAFANA_UID, gid: GRAFANA_UID },
      createAcl: { ownerUid: GRAFANA_UID, ownerGid: GRAFANA_UID, permissions: '755' },
    });

    // --- Red: la task solo recibe del SG del balanceador y solo en el puerto de Grafana (G7) ---
    this.securityGroup = new ec2.SecurityGroup(this, 'ServiceSecurityGroup', { vpc: props.host.vpc, description: `Grafana ${project} ${stage}: solo entra el balanceador` });
    // La regla de entrada (balanceador -> :3000) la agrega CDK al registrar el target group en el listener; el test G7 exige que sea la unica.
    this.fileSystem.connections.allowDefaultPortFrom(this.securityGroup);

    // Los secretos que el contenedor recibe por `secrets:` los lee el execution role, no el task role.
    const executionRole = new iam.Role(this, 'ExecutionRole', {
      assumedBy: new iam.ServicePrincipal(ECS_TASKS_PRINCIPAL),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName('service-role/AmazonECSTaskExecutionRolePolicy')],
    });
    this.adminSecret.grantRead(executionRole);

    // --- Logs (G15): la retencion es la del proyecto ---
    this.logGroup = new logs.LogGroup(this, 'LogGroup', { retention: props.logRetention, removalPolicy });

    // --- Task ---
    const taskDefinition = new ecs.FargateTaskDefinition(this, 'TaskDefinition', {
      cpu: props.size?.cpu ?? 256,
      memoryLimitMiB: props.size?.memoryMiB ?? 1024,
      taskRole,
      executionRole,
      runtimePlatform: { cpuArchitecture: ecs.CpuArchitecture.X86_64, operatingSystemFamily: ecs.OperatingSystemFamily.LINUX },
      volumes: [
        {
          name: 'grafana-data',
          efsVolumeConfiguration: { fileSystemId: this.fileSystem.fileSystemId, transitEncryption: 'ENABLED', authorizationConfig: { accessPointId: accessPoint.accessPointId, iam: 'ENABLED' } },
        },
      ],
    });

    const environment: Record<string, string> = {
      GF_SERVER_PROTOCOL: 'http', // el balanceador termina TLS
      GF_PATHS_DATA: DATA_PATH,
      GF_LOG_MODE: 'console',
      GF_ANALYTICS_REPORTING_ENABLED: 'false',
      GF_ANALYTICS_CHECK_FOR_UPDATES: 'false',
      GF_USERS_DEFAULT_THEME: 'dark',
      // Spike S3: el backend recorta el refresco de los dashboards provisionados a este minimo.
      GF_DASHBOARDS_MIN_REFRESH_INTERVAL: '1m',
      GF_DASHBOARDS_DEFAULT_HOME_DASHBOARD_PATH: `/etc/grafana/dashboards/${rendered.platformUid}.json`,
      GF_SECURITY_ALLOW_EMBEDDING: String(embedding),
      GF_SECURITY_COOKIE_SECURE: String(ingress.kind !== 'none'), // sin balanceador se entra por http://localhost (tunel)
      GF_USERS_VIEWERS_CAN_EDIT: 'false',
    };
    if (access.mode === 'kiosk') {
      // El rol es una CONSTANTE: la prop no lo expone (G5). Sin Explore ni edicion; sin version visible para el anonimo (spike S3).
      Object.assign(environment, { GF_AUTH_ANONYMOUS_ENABLED: 'true', GF_AUTH_ANONYMOUS_ORG_ROLE: 'Viewer', GF_AUTH_ANONYMOUS_HIDE_VERSION: 'true', GF_EXPLORE_ENABLED: 'false' });
    } else {
      Object.assign(environment, { GF_AUTH_ANONYMOUS_ENABLED: 'false' });
    }
    if (ingress.kind === 'alb-host') environment.GF_SERVER_ROOT_URL = `https://${ingress.hostname}`;
    if (ingress.kind === 'alb-path') Object.assign(environment, { GF_SERVER_ROOT_URL: ingress.rootUrl, GF_SERVER_SERVE_FROM_SUB_PATH: 'true' });

    const container = taskDefinition.addContainer('grafana', {
      containerName: 'grafana',
      image: ecs.ContainerImage.fromAsset(imageDir, { platform: ecrAssets.Platform.LINUX_AMD64 }),
      portMappings: [{ containerPort: PORT, protocol: ecs.Protocol.TCP }],
      environment,
      // G6: el admin entra por `secrets:` (Secrets Manager), nunca por `environment`.
      secrets: {
        GF_SECURITY_ADMIN_USER: ecs.Secret.fromSecretsManager(this.adminSecret, 'username'),
        GF_SECURITY_ADMIN_PASSWORD: ecs.Secret.fromSecretsManager(this.adminSecret, 'password'),
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'grafana', logGroup: this.logGroup }),
      // La imagen oficial trae curl (spike S3).
      healthCheck: { command: ['CMD-SHELL', `curl -f http://localhost:${PORT}/api/health || exit 1`], interval: cdk.Duration.seconds(30), timeout: cdk.Duration.seconds(5), retries: 3, startPeriod: cdk.Duration.seconds(60) },
    });
    container.addMountPoints({ containerPath: DATA_PATH, sourceVolume: 'grafana-data', readOnly: false });

    // --- Servicio: UNA task (G8). Dos escritores corromperian el sqlite; el deploy corta ~1 min y se acepta. ---
    this.service = new ecs.FargateService(this, 'Service', {
      cluster: props.host.cluster,
      taskDefinition,
      desiredCount: 1,
      minHealthyPercent: 0,
      maxHealthyPercent: 100,
      securityGroups: [this.securityGroup],
      vpcSubnets: subnets,
      assignPublicIp: false,
      enableExecuteCommand: false,
    });
    // La marca que lee NX-OBS-001 (F2b): como queda publicado este Grafana.
    const cfnService = this.service.node.defaultChild as ecs.CfnService;
    cfnService.addMetadata(OBSERVABILITY_METADATA_KEY, { version: 1, ingress: ingress.kind, ...(ingress.kind === 'alb-host' ? { host: ingress.hostname } : {}), ...(ingress.kind === 'alb-path' ? { path: ingress.path } : {}) });

    // --- Ventana de encendido: solo si el proyecto la declara (G17) ---
    if (props.power) {
      const scaling = this.service.autoScaleTaskCount({ minCapacity: 1, maxCapacity: 1 });
      scaling.scaleOnSchedule('PowerOn', { schedule: appscaling.Schedule.cron(props.power.onCron), minCapacity: 1, maxCapacity: 1, timeZone: props.power.timeZone });
      scaling.scaleOnSchedule('PowerOff', { schedule: appscaling.Schedule.cron(props.power.offCron), minCapacity: 0, maxCapacity: 0, timeZone: props.power.timeZone });
    }

    // --- Ingress ---
    if (ingress.kind !== 'none') {
      const targetGroup = new elbv2.ApplicationTargetGroup(this, 'TargetGroup', {
        vpc: props.host.vpc,
        port: PORT,
        protocol: elbv2.ApplicationProtocol.HTTP,
        targetType: elbv2.TargetType.IP,
        targets: [this.service],
        healthCheck: { path: '/api/health', interval: cdk.Duration.seconds(30), healthyThresholdCount: 2, unhealthyThresholdCount: 3, timeout: cdk.Duration.seconds(5) },
      });
      const cidrs = access.mode === 'kiosk' ? access.allowedCidrs : undefined;
      new elbv2.ApplicationListenerRule(this, 'ListenerRule', {
        listener: ingress.listener,
        priority: ingress.priority,
        conditions: [
          ingress.kind === 'alb-host' ? elbv2.ListenerCondition.hostHeaders([ingress.hostname]) : elbv2.ListenerCondition.pathPatterns([ingress.path, `${ingress.path}/*`]),
          ...(cidrs ? [elbv2.ListenerCondition.sourceIps([...cidrs])] : []),
        ],
        action: elbv2.ListenerAction.forward([targetGroup]),
      });
      if (ingress.kind === 'alb-host') {
        new route53.ARecord(this, 'DnsRecord', { zone: ingress.hostedZone, recordName: ingress.hostname, target: route53.RecordTarget.fromAlias(new route53Targets.LoadBalancerTarget(ingress.loadBalancer)) });
        this.url = `https://${ingress.hostname}`;
        this.browseUrl = browseUrl(this.url, rendered.platformUid);
        this.dashboards = rendered.catalog.map((e) => ({ ...e, url: access.mode === 'kiosk' ? `${this.url}${kioskPath(e.uid, e.dest)}` : browseUrl(this.url!, e.uid) }));
        if (access.mode === 'kiosk') {
          // Sin los `_dash.*` el kiosco de Grafana 13.1 deja visible el selector de tiempo (spike S3); sin `_dash.hideLinks` se pintan los links de navegacion (S1).
          this.kioskUrl = kioskUrl(this.url, rendered.platformUid);
        }
      }
    }

    // --- Tags `nextep:*` en todo lo que crea el construct (G16) ---
    for (const [k, v] of Object.entries(props.tags)) cdk.Tags.of(this).add(k, v);
  }
}
