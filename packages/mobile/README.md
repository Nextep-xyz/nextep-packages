# mobile

Paquetes para **aplicaciones móviles**: módulos de auth, push, deeplinks, almacenamiento seguro, utilidades de red y de actualización OTA.

**Entra:** código genérico que cualquier app móvil puede instalar, sin lógica de un producto concreto ni nombres internos. Nunca identificadores de firma, de push ni de stores.
**No entra:** pipelines de build y firma (viven en la plataforma de CI/CD), ni nada que fije un bundle ID o un esquema de URL.

Un paquete vive en `packages/mobile/<paquete>/` y se publica como `@nextep/<paquete>` (el nombre **no lleva el dominio**). Reglas comunes de todo paquete: [`AGENTS.md`](../../AGENTS.md) §2.

Aún no hay ningún paquete.
