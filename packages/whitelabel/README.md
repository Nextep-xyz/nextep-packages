# whitelabel

Paquetes para **productos de marca blanca**: contratos y utilidades para que una misma aplicación se presente con la identidad de cada marca (theming por configuración, esquema de la configuración de marca, resolución de marca por dominio).

**Entra:** mecanismos genéricos y parametrizables, sin ninguna marca, cliente o dominio real dentro del paquete. La marca llega siempre como **dato** de configuración, nunca como código.
**No entra:** assets, colores o textos de una marca concreta, ni la infraestructura de dominios y certificados (va en [`../iac`](../iac)).

Un paquete vive en `packages/whitelabel/<paquete>/` y se publica como `@nextep/<paquete>` (el nombre **no lleva el dominio**). Reglas comunes de todo paquete: [`AGENTS.md`](../../AGENTS.md) §2.

Aún no hay ningún paquete.
