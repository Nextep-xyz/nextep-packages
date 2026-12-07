# Generado por @nextep/grafana-observability: no editar a mano.
# Version pineada a proposito: subirla es un cambio revisado y se sube en todos los ambientes a la vez.
FROM grafana/grafana:13.1.0

# provisioning/ (datasource y provider) y dashboards/ viven en la imagen, no en EFS: /var/lib/grafana lo monta EFS y taparia los archivos.
COPY provisioning /etc/grafana/provisioning
COPY dashboards /etc/grafana/dashboards
