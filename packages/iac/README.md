# iac

Paquetes de **infraestructura como código**: reglas de costo y estándar sobre los templates sintetizados y constructs L3 genéricos de CDK.

**Entra:** reglas y constructs genéricos, sin nada interno (ni cuentas, ni ARNs reales, ni nombres de proyectos o tenants).
**No entra:** el catálogo de Legos ni cualquier construct con lógica de un producto: son privados y no se publican aquí.

Un paquete vive en `packages/iac/<paquete>/` y se publica como `@nextep/<paquete>` (el nombre **no lleva el dominio**). Reglas comunes de todo paquete: [`AGENTS.md`](../../AGENTS.md) §2.

| Paquete | Qué es |
|---|---|
| [`@nextep/cdk-guardrails`](cdk-guardrails) | Reglas de costo y estándar sobre los templates de CDK sintetizados |
| [`@nextep/ecs-private-service`](ecs-private-service) | Construct L3 genérico de un servicio ECS privado |
| [`@nextep/grafana-observability`](grafana-observability) | Observabilidad declarativa: dashboards de CloudWatch, provisioning e imagen de Grafana generados desde un manifiesto de la infraestructura |
