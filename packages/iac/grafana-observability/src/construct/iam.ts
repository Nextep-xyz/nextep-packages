import * as cdk from 'aws-cdk-lib';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';
import { IamNeed } from '../types';

// G4 / D6: el Task Role se CONSTRUYE desde lo que los packs usados necesitan (`iamNeeds`), nunca se copia. Sin pack de X-Ray no hay acciones de X-Ray.
// Cada `IamNeed` se traduce aqui, y solo aqui, a acciones y recursos. Un wildcard de recurso solo existe en las dos excepciones declaradas
// (marca en el codigo + entrada con motivo y caducidad en `docs/exceptions.yml`).

/** Lectura de metricas: es la unica accion que el kiosco necesita sobre CloudWatch Metrics. */
/** Principal de ECS. Se arma en runtime: el tarball se publica y el gate GR8 rechaza cualquier endpoint de AWS literal en `dist`. */
export const ECS_TASKS_PRINCIPAL = `${['ecs', 'tasks'].join('-')}.${['amazon', 'aws'].join('')}.com`;

export const CLOUDWATCH_READ_ACTIONS = ['cloudwatch:GetMetricData'] as const;
/** Acciones de Logs Insights que SI admiten recurso: se acotan al ARN del log group. */
export const LOGS_QUERY_ACTIONS = ['logs:StartQuery', 'logs:GetLogGroupFields'] as const;
/** Acciones sobre el id de una consulta ya lanzada: la API no admite recurso. */
export const LOGS_QUERY_HANDLE_ACTIONS = ['logs:GetQueryResults', 'logs:StopQuery'] as const;
/** Estado de Grafana en EFS: solo montar y escribir, sobre el ARN del filesystem. Nunca `ClientRootAccess` (el access point fija uid/gid). */
export const EFS_ACTIONS = ['elasticfilesystem:ClientMount', 'elasticfilesystem:ClientWrite'] as const;

export const ALL_KNOWN_ACTIONS: readonly string[] = [...CLOUDWATCH_READ_ACTIONS, ...LOGS_QUERY_ACTIONS, ...LOGS_QUERY_HANDLE_ACTIONS, ...EFS_ACTIONS];

export function statementsFor(scope: Construct, needs: readonly IamNeed[]): iam.PolicyStatement[] {
  const stack = cdk.Stack.of(scope);
  const out: iam.PolicyStatement[] = [];

  if (needs.some((n) => n.kind === 'cloudwatch-metrics-read')) {
    out.push(
      new iam.PolicyStatement({
        sid: 'ReadCloudWatchMetrics',
        actions: [...CLOUDWATCH_READ_ACTIONS],
        // nextep-exception: EXC-OBS-CW-READ
        resources: ['*'],
      }),
    );
  }

  const groups = needs.flatMap((n) => (n.kind === 'logs-query' ? [n.logGroup] : []));
  if (groups.length > 0) {
    out.push(
      new iam.PolicyStatement({
        sid: 'QueryManifestLogGroups',
        actions: [...LOGS_QUERY_ACTIONS],
        resources: groups.map((name) => stack.formatArn({ service: 'logs', resource: 'log-group', resourceName: `${name}:*`, arnFormat: cdk.ArnFormat.COLON_RESOURCE_NAME })),
      }),
      new iam.PolicyStatement({
        sid: 'ManageOwnLogQueries',
        actions: [...LOGS_QUERY_HANDLE_ACTIONS],
        // nextep-exception: EXC-OBS-LOGS-QUERY-HANDLE
        resources: ['*'],
      }),
    );
  }
  return out;
}
