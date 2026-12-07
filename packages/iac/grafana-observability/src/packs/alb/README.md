# Pack `alb`

Dibuja un Application Load Balancer: peticiones, errores 5xx (del balanceador y de los targets), latencia p50/p90/p99 y hosts sanos.

La dimension `LoadBalancer` es `app/<nombre>/<hash>` y el hash no se conoce al sintetizar. El pack usa `SEARCH` con el termino **anclado** `app/<nombre>/`: el nombre suelto casa por subcadena con otros balanceadores (verificado contra CloudWatch real), la `/` final no. G2 rechaza cualquier `SEARCH` sin un ancla del manifiesto.
