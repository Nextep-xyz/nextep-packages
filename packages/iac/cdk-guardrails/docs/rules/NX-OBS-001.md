# NX-OBS-001 — Todo Grafana tras el balanceador tiene regla de listener, certificado que cubre su host y DNS

| | |
|---|---|
| **Severidad** | `warn` (aviso: no rompe el build ni el exit code) |
| **Aplica en** | `dev`, `stg` y `prod` |
| **Excepción** | Sí (declarada dos veces, con caducidad) |
| **Falla cerrado** | Sí (avisa cuando no puede comprobarlo) |

## Qué verifica

Todo servicio ECS que lleva la marca `Metadata["nextep:observability"]` (la escribe el construct `GrafanaObservability` de `@nextep/grafana-observability`) y se publica por el balanceador compartido es **alcanzable de verdad**. La marca es `{ version: 1, ingress: "alb-host" | "alb-path" | "none", host?, path? }`.

Con `ingress: "alb-host"` exige tres cosas, **las tres en el app**:

1. **Regla de listener.** Una `AWS::ElasticLoadBalancingV2::ListenerRule` que reenvía al target group del servicio y que tiene una condición `host-header` para el host de la marca.
2. **Certificado.** El listener de esa regla es HTTPS y un certificado suyo (en `Certificates` o por `AWS::ElasticLoadBalancingV2::ListenerCertificate`) cubre el host: por nombre exacto (dominio o SAN) o por un comodín de **un solo nivel**. `*.shop.example.com` cubre `grafana.shop.example.com`; **no** cubre `grafana.ops.shop.example.com` ni `shop.example.com`.
3. **DNS.** Un `AWS::Route53::RecordSet` (o un `RecordSetGroup`) A, AAAA o CNAME con el nombre del host.

Con `ingress: "alb-path"` exige solo (1), por ruta: el host y el certificado son los de la aplicación. Con `ingress: "none"` no hay nada que verificar (acceso por túnel).

Las referencias se siguen entre stacks: `Ref`/`GetAtt`, `Fn::ImportValue` y **parámetros SSM** (el listener y el certificado suelen vivir en el stack del balanceador y llegar por SSM).

**No resoluble (avisa):** una marca ilegible o con otra versión; un `ListenerArn` que no resuelve a un listener del app (importado por ARN literal); un certificado importado por ARN o con un `DomainName` que no es un literal; una condición `host-header` que no es un literal; un `RecordSet` con `Name` o `Type` que no es un literal.

## Por qué

Olvidar cualquiera de las tres da el mismo síntoma, y llega tarde: un Grafana sano al que nadie puede entrar. Sin regla de listener, el balanceador responde 404; con un certificado que no cubre el host, el navegador muestra un error de TLS; sin registro DNS, el host no resuelve. Nada de eso falla en `cdk deploy` ni en el health check del target group: se descubre al abrir la URL.

El certificado es el caso traicionero. Un SAN de comodín cubre un nivel, y agregar un host de dos niveles (o un host nuevo a un dominio con SAN exactos) es un cambio en **otro stack**, que además puede ser de otro equipo y ser irreversible (el certificado de un dominio compartido se reemite, no se edita).

## Cómo corregirlo

- **Sin regla:** el construct la crea cuando recibe `ingress: { kind: "alb-host", … }`. Si ve este aviso, el servicio quedó sin la regla (¿se removió a mano, o la marca no corresponde al ingress real?).
- **Certificado que no cubre:** agregue el host (o un comodín de un solo nivel) a los `SubjectAlternativeNames` del certificado del listener, en el stack que lo crea, **antes** de desplegar el Grafana.
- **Sin DNS:** el construct crea el registro A cuando recibe la `hostedZone`; si el DNS vive en otro app, declare la excepción con motivo, dueño y caducidad.

## De dónde viene

Diseñada junto al Lego de Grafana (`F-OBS`): el construct no puede comprobar el certificado ni el listener porque los recibe importados (un `IApplicationListener`), así que esa verificación se hace aquí, sobre el template sintetizado del proyecto completo, que es lo único donde el listener y el certificado coexisten.

## Límites conocidos

- Solo ve lo que el app declara. Un listener, certificado o registro DNS creado a mano o en otro app da aviso («no se puede comprobar»): es justo lo que la regla quiere hacer visible.
- No comprueba que el certificado esté **emitido/validado** ni que la zona hospede el dominio: eso no se ve en el template.
- No evalúa las condiciones `source-ip` de la regla ni que la prioridad sea única en el listener (CloudFormation ya rechaza prioridades repetidas).
- El nombre de la marca es un contrato con el construct: renombrarla en un lado sin el otro deja la regla sin sujetos (el fixture `fail` del repo lo detecta).
