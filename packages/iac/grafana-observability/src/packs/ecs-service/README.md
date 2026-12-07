# Pack `ecs-service`

Dibuja un servicio ECS Fargate. Dimensiones **exactas** (`ClusterName`, `ServiceName`), sin `SEARCH` ni comodines.

| Panel | Telemetria | Notas |
|---|---|---|
| CPU (%) y Memoria (%) | `AWS/ECS` | Umbral de aviso: `options.cpuWarnPct` / `memoryWarnPct` (80) |
| Tareas: corriendo vs deseadas | `ECS/ContainerInsights` | **Solo se renderiza si el cluster tiene Container Insights** (cobra por metrica custom) |
| Latencia p50-p99, peticiones y 5xx del servicio | `AWS/ApplicationELB` | Solo con `options.targetGroupName` fisico: el nombre autogenerado lleva un hash desconocido al sintetizar |
| Logs | `Logs` | Solo con `options.logGroup`; van al dashboard `<servicio>-logs`, que no autorefresca |

La latencia usa el truco del latido (ver `percentileQueries` en `panels.ts`): la serie se ata a la CPU del servicio para que no queden huecos cuando no hay trafico.
