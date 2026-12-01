# tooling

Paquetes de **herramientas de ingeniería** que no pertenecen a un runtime concreto: el método de gates ejecutables, escáneres de higiene, utilidades de CI.

**Entra:** herramientas genéricas que un repo instala como dependencia de desarrollo.
**No entra:** código que se ejecuta en producción de un servicio (va en [`../back`](../back)) ni reglas específicas de una nube (van en [`../iac`](../iac)).

Un paquete vive en `packages/tooling/<paquete>/` y se publica como `@nextep/<paquete>` (el nombre **no lleva el dominio**). Reglas comunes de todo paquete: [`AGENTS.md`](../../AGENTS.md) §2.

| Paquete | Qué es |
|---|---|
| [`@nextep/gates`](gates) | El método: gates que descubren sus sujetos por disco, excepciones declaradas dos veces y escáner de higiene para repos públicos |
