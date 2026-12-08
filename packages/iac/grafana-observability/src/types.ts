// Contrato publico (spec observability-l3 §2.2). El manifiesto es DATOS: una union discriminada por `kind`; la forma de la infraestructura
// decide que paneles se dibujan. Todo nombre es un string fisico y determinista (nunca un Token de CDK): el JSON se hornea en la imagen al sintetizar.

/** Namespaces de telemetria que un pack puede leer. `ECS/ContainerInsights` es el unico que cuesta por existir (metricas custom). */
export const TELEMETRY = ['AWS/ECS', 'ECS/ContainerInsights', 'AWS/ApplicationELB', 'AWS/RDS', 'Logs'] as const;
export type Telemetry = (typeof TELEMETRY)[number];

/** Ajuste fino por pack (nivel N1). Todo es opcional; los defaults salen del pack. */
export interface EcsServiceOptions {
  /** Umbral de aviso de CPU (%). Default 80. */
  cpuWarnPct?: number;
  /** Umbral de aviso de memoria (%). Default 80. */
  memoryWarnPct?: number;
  /**
   * Nombre FISICO del target group del servicio (`targetGroupName` de CDK). Sin el, el dashboard omite latencia y 5xx por servicio: el nombre
   * autogenerado lleva un hash que no se conoce al sintetizar (igual que el del balanceador, spike S1).
   */
  targetGroupName?: string;
  /** Log group del servicio: sus logs van al dashboard `<servicio>-logs`. */
  logGroup?: string;
}
export interface AlbOptions {
  /** Umbral de aviso de latencia p99 en segundos. Default 1. */
  latencyWarnSeconds?: number;
}
export interface RdsInstanceOptions {
  /** Umbral de aviso de CPU (%). Default 80. */
  cpuWarnPct?: number;
  /** Umbral de aviso de almacenamiento libre (GiB). Default 5. */
  freeStorageWarnGiB?: number;
}

interface TargetBase {
  /** Titulo humano del alcance; no afecta a ningun `uid`. */
  label?: string;
}

export type Target =
  | (TargetBase & { kind: 'ecs-service'; cluster: string; service: string; options?: EcsServiceOptions })
  | (TargetBase & { kind: 'alb'; loadBalancerName: string; options?: AlbOptions })
  | (TargetBase & { kind: 'rds-instance'; instanceIdentifier: string; burstable?: boolean; options?: RdsInstanceOptions })
  | (TargetBase & { kind: 'logs'; logGroups: readonly string[]; label: string });

export type TargetKind = Target['kind'];
export type TargetOf<K extends TargetKind> = Extract<Target, { kind: K }>;

export interface ObservabilityManifest {
  /** Nombre corto del proyecto (`shop`). Entra en los `uid` (irreversible: URLs e iframes los referencian). */
  project: string;
  /** Ambiente (`dev`, `stg`, `prod`). */
  stage: string;
  region: string;
  /**
   * Lo dice el cluster. Los paneles que leen `ECS/ContainerInsights` no se renderizan si es `false`; si es `true` y ningun panel lo lee, el
   * consumidor esta pagando metricas custom para nada (G11: `requiredTelemetry.containerInsights` debe coincidir).
   */
  containerInsights: boolean;
  targets: readonly Target[];
}

/**
 * Catalogo CERRADO de tipos de seccion (spec observability-l3-v2 §2.1). Cada seccion de un dashboard abre con un `row` cuyo titulo empieza por uno de
 * estos tipos: asi un dashboard dice QUE es cada cosa (un contenedor, un balanceador, una base de datos) aunque compartan dashboard. Un tipo nuevo
 * es una entrada revisada aqui, con el golden del pack que lo usa (I2: es contrato de varios repos).
 */
export const SECTION_KINDS = ['Contenedor', 'Balanceador', 'Base de datos', 'Proxy de base de datos', 'Función', 'Funciones', 'API', 'Cola', 'Firewall', 'Correo', 'Logs'] as const;
export type SectionKind = (typeof SECTION_KINDS)[number];

/** Encabezado de una seccion: `<kind> · <what> <name>`. `name` es el nombre FISICO del target (G1: exacto, jamas un Token). */
export interface Section {
  kind: SectionKind;
  /** Que es, en dos palabras (`ALB`, `ECS Fargate`, `RDS`). Vacio/ausente para los logs. */
  what?: string;
  name: string;
}

/** Que recurso del template sintetizado cubre un pack (G25): de aqui sale lo que `findUncovered` exige que el manifiesto declare. */
export interface Covers<K extends TargetKind = TargetKind> {
  /** Tipo de recurso de CloudFormation (`AWS::ECS::Service`). */
  resourceType: string;
  /** Propiedad con el nombre FISICO del recurso (`ServiceName`): la que el target debe repetir exacta. */
  nameProperty: string;
  /** El nombre fisico que el target declara para ese recurso (`target.service`): lo que se cruza contra `nameProperty` del synth. */
  name(target: TargetOf<K>): string;
}

/** Lo que un pack necesita poder leer. El construct (F2) lo traduce a acciones y ARN; aqui no hay cuentas ni ARN. */
export type IamNeed =
  /** Lectura de metricas de CloudWatch: la accion no admite recurso (excepcion declarada, EXC-OBS-CW-READ). */
  | { kind: 'cloudwatch-metrics-read' }
  /** Consultas de Logs Insights sobre UN log group (acotado a su ARN). */
  | { kind: 'logs-query'; logGroup: string };

/** Cuerpo de un panel de Grafana sin `id` ni `gridPos` (los asigna el renderer). */
export type PanelBody = Readonly<Record<string, unknown>>;

export interface PanelSpec {
  /** Ancho en la rejilla de 24 columnas. */
  w: number;
  h: number;
  /** Telemetria que lee este panel. Si incluye `ECS/ContainerInsights` y el cluster no lo tiene, el renderer lo omite. */
  requires?: readonly Telemetry[];
  /** `main` = dashboard del alcance; `logs` = dashboard de logs del alcance (sin autorefresco). */
  dest?: 'main' | 'logs';
  panel: PanelBody;
}

export interface RenderCtx {
  project: string;
  stage: string;
  region: string;
  containerInsights: boolean;
}

export interface PanelPack<K extends TargetKind = TargetKind> {
  /** Id estable del pack (nombre de su carpeta en `src/packs/`). */
  id: string;
  /** semver; va al `description` de cada dashboard que lo uso. */
  version: string;
  appliesTo: K;
  /** Union de la telemetria que lee el pack (G18). */
  requires: readonly Telemetry[];
  /** Target ficticio: alimenta el golden del pack y los gates por disco. */
  example: TargetOf<K>;
  /**
   * Que recurso del synth cubre (G25), o `null` si ninguno: un pack de logs no cubre un tipo de recurso (un log group no es carga de trabajo
   * que el manifiesto deba declarar). Es explicito a proposito: un pack que se olvida de decidirlo no pasa G25.
   */
  covers: Covers<K> | null;
  /** Encabezado (`row`) con el que el pack abre sus paneles de cada destino. Se pide solo para los destinos en los que el pack emite paneles (G21). */
  section(target: TargetOf<K>, dest: 'main' | 'logs'): Section;
  iam(target: TargetOf<K>): readonly IamNeed[];
  /** Puro: mismo input, mismos bytes. */
  render(target: TargetOf<K>, ctx: RenderCtx): readonly PanelSpec[];
}

export type AnyPack = { [K in TargetKind]: PanelPack<K> }[TargetKind];

export interface RequiredTelemetry {
  /** Algun panel renderizado lee `ECS/ContainerInsights`. */
  containerInsights: boolean;
  /** Union de `requires` de los packs usados, ordenada. */
  namespaces: readonly Telemetry[];
}
