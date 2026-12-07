# Pack `rds-instance`

Dibuja una instancia RDS (no Aurora) con **solo metricas basicas de `AWS/RDS`**: CPU, creditos de CPU (si `burstable: true`), conexiones, memoria libre, almacenamiento libre (aviso por debajo de `options.freeStorageWarnGiB`, 5 GiB), IOPS y latencia de disco. Performance Insights y Enhanced Monitoring no se leen: los proyectos que usan este pack los tienen apagados.
