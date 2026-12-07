# @nextep/grafana-observability

Observabilidad **declarativa** sobre Grafana. El proyecto declara qué infraestructura tiene (servicios ECS, balanceador, base de datos, logs) y el paquete **genera**, de forma determinista, los dashboards de CloudWatch, el provisioning y el contexto de build de la imagen de Grafana. Nadie escribe ni copia un JSON de dashboard.

> **Estado: `0.1.0`, sin publicar.** Trae el núcleo puro (manifiesto, *panel packs*, renderer; sin CDK) y el construct `GrafanaObservability`, que instala Grafana en Fargate con esos dashboards horneados en la imagen. El núcleo se importa sin cargar CDK; el construct pide `aws-cdk-lib` y `constructs`.

## Instalación

El paquete **no está en ningún registry de npm**: se distribuye como tarball adjunto a un Release de GitHub y se instala por URL con la versión exacta, sin credenciales:

```json
"devDependencies": {
  "@nextep/grafana-observability": "https://github.com/<org>/nextep-packages/releases/download/grafana-observability-v0.1.0/nextep-grafana-observability-0.1.0.tgz"
}
```

Sin dependencias de runtime para el núcleo. El construct requiere `aws-cdk-lib >=2.275.0 <3` y `constructs ^10` como *peer dependencies* (opcionales: quien solo renderiza no las instala). Node `>=22`.

## Uso

```ts
import { ObservabilityManifest, writeImageDir } from '@nextep/grafana-observability';

const manifest: ObservabilityManifest = {
  project: 'shop',
  stage: 'dev',
  region: 'us-east-2',
  containerInsights: false,            // lo dice el cluster
  targets: [
    { kind: 'ecs-service', cluster: 'shop-dev', service: 'shop-erp',
      options: { targetGroupName: 'shop-erp-dev', logGroup: '/ecs/shop-erp-dev' } },
    { kind: 'alb', loadBalancerName: 'shop-dev' },
    { kind: 'rds-instance', instanceIdentifier: 'shop-dev-db', burstable: true },
  ],
};

writeImageDir(manifest, 'cdk.out/grafana-image');   // Dockerfile + provisioning/ + dashboards/
```

`renderDashboards(manifest)` es la función pura (sin disco): devuelve los JSON, el `uid` del dashboard de inicio, los packs usados y `requiredTelemetry`. `iamNeeds(manifest)` devuelve qué necesita leer el Task Role, derivado de los packs usados.

## Construct de CDK

```ts
import { GrafanaObservability } from '@nextep/grafana-observability';

const grafana = new GrafanaObservability(this, 'Grafana', {
  manifest,                                           // el mismo de arriba
  host: { vpc, cluster },                             // importados, como en cualquier stack de aplicación
  ingress: { kind: 'alb-host', listener, loadBalancer, hostedZone, hostname: 'grafana.shop.example.com', priority: 100 },
  logRetention: RetentionDays.ONE_MONTH,              // obligatoria: sale de la fuente única del proyecto
  tags: { 'nextep:project': 'shop', 'nextep:environment': 'dev' },
});
grafana.kioskUrl;   // https://<host>/d/<platform>?orgId=1&kiosk&refresh=5m&_dash.hide…
```

- **Una sola task** (`desiredCount 1`, `minHealthy 0`, `maxHealthy 100`): el estado es sqlite sobre EFS y dos escritores lo corrompen. Un deploy corta ~1 min.
- **Acceso `kiosk` por defecto**: anónimo con rol `Viewer` **fijo** (la prop no expone el rol), sin Explore ni edición, pensado para una pantalla sin teclado. `{ mode: 'login' }` lo apaga. `allowedCidrs` restringe la regla del listener. **Riesgo aceptado del modo kiosk**: un visitante anónimo puede consultar CloudWatch con el rol de la task (acotado a lectura de métricas y a los log groups del manifiesto).
- **`ingress`**: `alb-host` (default recomendado: cookies y origen propios), `alb-path` (solo con `access: login`: bajo el origen de la aplicación un Grafana anónimo mezclaría cookies y XSS) o `none` (túnel).
- **IAM derivado de los packs usados** (G4): sin pack de logs, el rol no lleva acciones de `logs:*`. Los dos únicos `Resource: '*'` (`GetMetricData`, y `GetQueryResults`/`StopQuery` si hay logs) son excepciones declaradas dos veces (marca en el código + `docs/exceptions.yml`).
- **Admin por Secrets Manager** (G6): `/<project>/grafana/<stage>/admin`, inyectado por `secrets:` al execution role; el password solo vale en el primer arranque (vive en el sqlite).
- **EFS cifrado, tránsito cifrado, access point uid/gid 472 y resource policy propia** (G9): solo el task role, solo montar y escribir. Sin esa policy, CDK agrega `Principal: *` con `ClientRootAccess` en cuanto hay un `grant`. `RETAIN` por defecto.
- **Ventana de encendido opcional** (`power`, G17): acciones programadas de Application Auto Scaling; el horario lo aporta el proyecto.
- El servicio lleva `Metadata["nextep:observability"]` (`ingress`, `host`/`path`): es lo que lee la regla `NX-OBS-001` de `@nextep/cdk-guardrails` para exigir regla de listener, certificado y DNS.

## Qué dibuja

| Target | Pack | Dashboard |
|---|---|---|
| `ecs-service` | [`ecs-service`](src/packs/ecs-service/README.md) | `<project>-<stage>-<servicio>` (+ `…-<servicio>-logs`) |
| `alb` | [`alb`](src/packs/alb/README.md) | `<project>-<stage>-platform` |
| `rds-instance` | [`rds-instance`](src/packs/rds-instance/README.md) | `<project>-<stage>-platform` |
| `logs` | [`logs`](src/packs/logs/README.md) | `<project>-<stage>-logs` |

Los `uid` son deterministas y **estables**: URLs, favoritos e iframes los referencian. `platform` es el dashboard de inicio.

## Decisiones de diseño (y los guards que las hacen cumplir)

- **La forma de la infra es el input, no un parámetro de dashboard.** Infra nueva = un pack nuevo, no un JSON suelto en el proyecto.
- **Nombres exactos, nunca Tokens** (G1): el JSON se hornea en la imagen al sintetizar, y un Token de CDK no tiene valor ahí. Un Token, un nombre vacío, con mayúsculas o con comodín hace fallar el render nombrando el campo.
- **Queries acotadas al manifiesto** (G2): dimensiones exactas (`matchExact`) y, donde el hash obliga (balanceador), `SEARCH` con un término **anclado** `app/<nombre>/`: el nombre suelto casa por subcadena con otros recursos. Ningún marcador `__X__` sin resolver.
- **Solo lectura y costo acotado** (G3): `editable: false`, `uid` válido, refresco mínimo 1 min (5 min por defecto) y los logs en su **propio dashboard sin autorefresco** y con rango corto (Logs Insights cobra por GB escaneado y Grafana no tiene refresco por panel).
- **Container Insights solo si un panel lo lee** (G11): los paneles que lo leen no se renderizan donde el cluster no lo tiene. `requiredTelemetry.containerInsights` debe coincidir con el cluster; si no, se están pagando métricas custom para nada.
- **Determinismo** (G14): mismo manifiesto, mismos bytes; un golden por pack. Un cambio de pack es un diff de snapshot que se revisa.
- **Imagen con versión exacta** (G10): `FROM grafana/grafana:<semver>` desde una sola constante; sin `latest`, sin `sed`, sin build args.
- **Cada guard del construct verificado en rojo** (G4–G9, G13, G15–G17): los tests corren sobre el template sintetizado y se comprobaron rompiendo el construct a propósito.
- **Todo pack descubierto por disco** (G18): una carpeta en `src/packs/` queda sujeta a los gates con solo aparecer (README, golden, `requires`, `iam()`, entrada en el catálogo).

Los linters de G2, G3 y G10 (`lintDashboard`, `lintProvider`, `lintDockerfile`) son públicos: un dashboard escrito a mano pasa por las mismas reglas.

## Pruebas

```bash
pnpm test                                    # desde la raíz del repo
NEXTEP_DOCKER_TESTS=1 pnpm test             # además construye la imagen y la arranca en un Grafana real (necesita Docker)
UPDATE_GOLDEN=1 pnpm test                    # regenera los golden; revisa el diff antes de commitear
```

Desde Git Bash en Windows, un `docker run` manual con variables `GF_*` que parecen rutas necesita `MSYS_NO_PATHCONV=1`.

## Límites

- Solo **CloudWatch** (AWS). Sin tracing, alerting de Grafana ni dashboards de Azure.
- El paquete **dibuja** el estado; no crea alarmas ni tópicos SNS.
- El construct no crea la VPC, el cluster, el balanceador, el certificado ni la zona: los recibe importados. El SAN del certificado debe cubrir el host (lo verifica `NX-OBS-001`).
- Grafana no filtra por stage: IAM no puede acotar la lectura de métricas, así que el aislamiento entre stages es el de las queries (nombres exactos), no el de los permisos.

## Licencia

Apache-2.0 (ver `LICENSE` y `NOTICE`).
