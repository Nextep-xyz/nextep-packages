# front

Paquetes para **aplicaciones web**: componentes y hooks genéricos, cliente tipado de APIs, manejo de sesión, utilidades de ruteo y formularios.

**Entra:** código genérico que cualquier app web puede instalar, sin lógica de un producto concreto, sin marca propia y sin nombres internos.
**No entra:** theming de una marca (va en [`../whitelabel`](../whitelabel)), infraestructura de hosting (va en [`../iac`](../iac)), ni pantallas completas de un producto.

Un paquete vive en `packages/front/<paquete>/` y se publica como `@nextep/<paquete>` (el nombre **no lleva el dominio**). Reglas comunes de todo paquete: [`AGENTS.md`](../../AGENTS.md) §2.

Aún no hay ningún paquete.
