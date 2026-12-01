# back

Paquetes para el **código de servicios y APIs**: utilidades de runtime, middleware, validación de contratos, errores, paginación, clientes genéricos.

**Entra:** código genérico que cualquier servicio puede instalar, sin lógica de un producto concreto ni nombres internos.
**No entra:** infraestructura (va en [`../iac`](../iac)), lógica de negocio de un producto, ni nada que dependa de un tenant o cliente específico.

Un paquete vive en `packages/back/<paquete>/` y se publica como `@nextep/<paquete>` (el nombre **no lleva el dominio**: mover un paquete de dominio no cambia su nombre ni sus tags). Reglas comunes de todo paquete: [`AGENTS.md`](../../AGENTS.md) §2.

Aún no hay ningún paquete.
