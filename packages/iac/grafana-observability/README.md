# @nextep/grafana-observability

Observabilidad **declarativa** sobre Grafana. El proyecto declara qué infraestructura tiene (servicios ECS, balanceador, base de datos, logs) y el paquete **genera**, de forma determinista, los dashboards de CloudWatch, el provisioning y el contexto de build de la imagen de Grafana. Nadie escribe ni copia un JSON de dashboard.

> **Estado: `0.2.1`.** Trae el núcleo puro (manifiesto, *panel packs*, renderer; sin CDK), el construct `GrafanaObservability`, que instala Grafana en Fargate con esos dashboards horneados en la imagen, y el subpath `/testing` con el gate de cobertura (`findUncovered`). El núcleo (manifiesto, packs, renderer) no usa CDK, pero el índice raíz reexporta el construct: importar `@nextep/grafana-observability` carga `aws-cdk-lib`, así que hay que tenerlo instalado aunque solo se renderice (deuda conocida, sin separar en un subpath todavía).

## Instalación

El paquete **no está en ningún registry de npm**: se distribuye como tarball adjunto a un Release de GitHub y se instala por URL con la versión exacta, sin credenciales:

```json
"devDependencies": {
  "@nextep/grafana-observability": "https://github.com/<org>/nextep-packages/releases/download/grafana-observability-v0.2.1/nextep-grafana-observability-0.2.1.tgz"
}
```

Sin dependencias de runtime para el núcleo. El construct requiere `aws-cdk-lib >=2.275.0 <3` y `constructs ^10` como *peer dependencies* (declaradas opcionales, pero hoy el índice raíz las necesita; ver Estado). Node `>=22`.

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
grafana.kioskUrl;   // https://<host>/d/<platform>?orgId=1&kiosk&_dash.hideTimePicker=true&_dash.hideVariables=true&refresh=5m
grafana.browseUrl;  // https://<host>/d/<platform>?orgId=1  (con el menú de Grafana; solo con ingress alb-host)
grafana.dashboards; // PublishedDashboard[]: { uid, title, section, url? } de cada dashboard del catálogo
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

| Target | Pack | Dashboard | Sección (fila) |
|---|---|---|---|
| `ecs-service` | [`ecs-service`](src/packs/ecs-service/README.md) | `<project>-<stage>-<servicio>` (+ `…-<servicio>-logs`) | `Contenedor` (logs: `Logs`) |
| `alb` | [`alb`](src/packs/alb/README.md) | `<project>-<stage>-platform` | `Balanceador` |
| `rds-instance` | [`rds-instance`](src/packs/rds-instance/README.md) | `<project>-<stage>-platform` | `Base de datos` |
| `logs` | [`logs`](src/packs/logs/README.md) | `<project>-<stage>-logs` | `Logs` |

Los `uid` son deterministas y **estables**: URLs, favoritos e iframes los referencian. El alcance de un servicio pierde el prefijo del proyecto (`shop-erp` → `shop-dev-erp`, no `shop-dev-shop-erp`); un nombre que igual lo repite, o que hace pasar el `uid` de 40 caracteres, falla el render nombrando el servicio (G23). `platform` es el dashboard de inicio.

### Secciones

Cada pack declara **una sección por target** (`section()`): una fila (`row`) con título `<Tipo> · <detalle>` que abre el bloque de paneles de ese recurso. `<Tipo>` sale de un catálogo cerrado (`SECTION_KINDS`: `Contenedor`, `Balanceador`, `Base de datos`, `Proxy de base de datos`, `Función`, `Funciones`, `API`, `Cola`, `Firewall`, `Correo`, `Logs`); un pack sin `section()` rompe el gate G21. Cuántos paneles caben en un dashboard lo acota G27 (máximo 40 queries de CloudWatch por dashboard: pasado ese tope el render falla, no degrada).

### Navegación entre dashboards

Cada dashboard lleva, en `links`, un enlace explícito (`type: 'link'`) a **todos los demás** del catálogo, con la URL kiosk ya armada y `keepTime: false`. No se usa `_dash.hideLinks`: medido con Grafana 13.1 en un iframe, con el flag no se pinta ningún enlace y sin él se pintan todos; y los enlaces por tag (`type: 'dashboards'`) pierden `kiosk` y los flags `_dash.hide*` al hacer clic, por eso los enlaces son explícitos y con la URL kiosk ya armada (G22). Etiquetas únicas por dashboard (el render falla si dos colisionan) y alcances reservados (`platform`, `logs`) que un servicio no puede tomar. El catálogo (`uid`, etiqueta, sección) sale en `RenderResult.catalog` y de ahí lo consume el construct.

### `@nextep/grafana-observability/testing`

`findUncovered(templates, targets, { exceptions, … })` es el gate de cobertura que antes copiaba cada proyecto: recorre las plantillas CloudFormation sintetizadas, descubre por tipo de recurso lo que **debería** estar observado y devuelve `{ subjects, problems }` con lo que el manifiesto no cubre. Cada pack declara qué cubre (`covers`: tipo de recurso, propiedad con el nombre y cómo leerlo del target). Las excepciones se declaran con motivo y caducidad. Falla si no encuentra sujetos: un gate sin sujetos pasa en verde y no prueba nada. Un recurso nuevo (p. ej. otra Lambda) que alguien olvida declarar en el manifiesto **rompe el build** nombrando el recurso.

### Changelog

- **0.2.1** — Los dashboards de logs (y los links hacia ellos) dejan visible la barra de variables en kiosco: ahi vive el buscador `filter`. El selector de tiempo sigue oculto. Nuevo `kioskPath(uid, dest)` y `KIOSK_LOGS_FLAGS`.
- **0.2.0** — Secciones y navegación; `kioskUrl` sin `_dash.hideLinks`; `browseUrl` y `dashboards`; subpath `/testing` con `findUncovered`; G27 (tope de queries). **Cambio de `uid`**: el alcance de un servicio pierde el prefijo del proyecto (`<project>-<stage>-<project>-erp` → `<project>-<stage>-erp`). Las URL, favoritos e iframes que apunten a los `uid` anteriores dejan de resolver: se publica como versión menor (`0.x`) y el consumidor debe actualizar esas referencias al subir.
- **0.1.1** — Los paneles de CloudWatch llevan `metricEditorMode` explícito (sin él el navegador descarta la query y el panel dice «No data»).

## Decisiones de diseño (y los guards que las hacen cumplir)

- **La forma de la infra es el input, no un parámetro de dashboard.** Infra nueva = un pack nuevo, no un JSON suelto en el proyecto.
- **Nombres exactos, nunca Tokens** (G1): el JSON se hornea en la imagen al sintetizar, y un Token de CDK no tiene valor ahí. Un Token, un nombre vacío, con mayúsculas o con comodín hace fallar el render nombrando el campo.
- **Queries acotadas al manifiesto** (G2): dimensiones exactas (`matchExact`) y, donde el hash obliga (balanceador), `SEARCH` con un término **anclado** `app/<nombre>/`: el nombre suelto casa por subcadena con otros recursos. Ningún marcador `__X__` sin resolver.
- **Solo lectura y costo acotado** (G3): `editable: false`, `uid` válido, refresco mínimo 1 min (5 min por defecto) y los logs en su **propio dashboard sin autorefresco** y con rango corto (Logs Insights cobra por GB escaneado y Grafana no tiene refresco por panel).
- **Container Insights solo si un panel lo lee** (G11): los paneles que lo leen no se renderizan donde el cluster no lo tiene. `requiredTelemetry.containerInsights` debe coincidir con el cluster; si no, se están pagando métricas custom para nada.
- **Determinismo** (G14): mismo manifiesto, mismos bytes; un golden por pack. Un cambio de pack es un diff de snapshot que se revisa.
- **Imagen con versión exacta** (G10): `FROM grafana/grafana:<semver>` desde una sola constante; sin `latest`, sin `sed`, sin build args.
- **Cada guard del construct verificado en rojo** (G4–G9, G13, G15–G17): los tests corren sobre el template sintetizado y se comprobaron rompiendo el construct a propósito.
- **Todo pack descubierto por disco** (G18): una carpeta en `src/packs/` queda sujeta a los gates con solo aparecer (README, golden, `requires`, `iam()`, entrada en el catálogo, `section()` y `covers`: G21, G25).
- **Navegación y secciones verificadas en un Grafana real** (G22): la prueba Docker abre los dashboards por la API y comprueba enlaces y filas.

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
