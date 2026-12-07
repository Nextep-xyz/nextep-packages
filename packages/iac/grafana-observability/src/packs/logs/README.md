# Pack `logs`

Log groups sueltos (los que no son de un servicio ECS del manifiesto). Van al dashboard `<project>-<stage>-logs`, **sin autorefresco** y con rango corto: Logs Insights cobra por GB escaneado y Grafana no tiene refresco por panel, asi que los logs viven aparte. Filtro por la variable `$filter` (regex).
