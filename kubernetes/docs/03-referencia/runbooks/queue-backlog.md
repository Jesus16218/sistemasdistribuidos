# Runbook: cola acumulada / DLQ

**Para quién:** tú, que estás viendo la cola crecer. **Estado:** es un procedimiento escrito; quien preparó esta documentación no lo ha ejecutado ni verificado. Sustituye `<env>`, `<n>` y los marcadores de credenciales. Las colas están definidas en `deploy/platform/rabbitmq/` y los workers en `worker/`. Como siempre, esto describe el plan completo (Flux, HA, Wazuh y DNS); si estás en el perfil ultra-lite, léelo como referencia.

## 1. Detección

Señales (mira [../slo.md](../slo.md)): `RabbitMQQueueDepthHigh`, `RabbitMQConsumerLag`, `RabbitMQDLQMessages`, p95 de la API subiendo o una alerta de Slack/Wazuh. Comprueba desde el clúster:

```sh
kubectl -n store-data exec deploy/rabbitmq -- \
  rabbitmqctl list_queues name type messages messages_ready messages_unacknowledged consumers
kubectl -n store-data exec deploy/rabbitmq -- rabbitmqctl list_consumers
kubectl -n store-data get pods,pvc -o wide
kubectl -n store get pods -o wide
kubectl -n store logs deploy/worker --tail=200
```

Alternativa con la UI de gestión:

```sh
kubectl -n store-data port-forward svc/rabbitmq 15672:15672
curl -u '<user>:<password>' http://127.0.0.1:15672/api/queues
```

Señales de salud: el tipo de cola quórum es `quorum`, hay consumidores > 0, `messages_ready` se mantiene o baja y no aparecen excepciones repetidas en los logs del worker.

## 2. Triage

- **Sin consumidores:** el Deployment del worker no está listo, el binding de la cola está mal o hay un problema de RBAC/secret. Revisa `kubectl -n store describe deploy/worker` y `kubectl -n store get events --sort-by=.lastTimestamp | tail -30`.
- **Mensajes sin confirmar atascados:** el worker se cayó a mitad de mensaje o el prefetch es demasiado alto; mira los logs y los límites de reentrega.
- **Mensaje venenoso:** un mensaje se recola una y otra vez y llena la DLQ; antes de tocar nada, inspecciona un ejemplo del payload desde la UI de gestión.
- **Pico del publicador:** la API publica más rápido de lo que los workers pueden procesar; mira las métricas RED y la tasa de llegada en Grafana.
- **Cuidado con 8 GB en dev:** escalar workers cuesta memoria. Prefiere arreglar la causa antes que añadir réplicas; mantén dev en 1-2 réplicas salvo que hayas confirmado capacidad.

## 3. Mitigación

```sh
kubectl -n store scale deploy/worker --replicas=<n>
kubectl -n store rollout status deploy/worker --timeout=5m
kubectl -n store logs deploy/worker --tail=100 -f
```

Si el worker está atascado pero los datos están a salvo, reinícialo:

```sh
kubectl -n store rollout restart deploy/worker
kubectl -n store rollout status deploy/worker --timeout=5m
```

Los `ScaledObject`s opcionales de KEDA están en `deploy/platform/autoscaling/` y vienen suspendidos. Si `kubectl get scaledobjects -A` muestra `worker` como Ready, no escales a mano: el autoscaler sobrescribirá tu número de réplicas. En `deploy/platform/autoscaling/README.md` están los pasos para activarlos o desactivarlos.

## 4. Cómo tratar la DLQ

1. Identifica los mensajes fallidos y la causa (esquema, falta de clave de idempotencia, fallo de MongoDB/Redis aguas abajo).
2. Arregla el código/esquema en Git y despliega con Flux (mira [deploy.md](./deploy.md)); no parchees la cola a mano.
3. Vuelve a publicar los mensajes corregidos por la ruta normal del publicador con la **clave de idempotencia original**, para que el worker pueda deduplicar.
4. No vacíes la DLQ sin una decisión explícita: esos mensajes son la prueba de trabajo perdido. Los datos de los mensajes de la cola quórum viven en los volúmenes persistentes de RabbitMQ; las definiciones (exchanges/queues/bindings) se exportan como se describe en [../backup-restore.md](../backup-restore.md).

## 5. Cuándo escalar

- Si la cola sigue creciendo durante >15 minutos, la DLQ está > 0 durante >10 minutos o el p95 supera 200 ms: avisa al responsable de la aplicación y revisa el consumo del presupuesto de errores.
- Si el pod de RabbitMQ está `CrashLoopBackOff` o el PVC no está `Bound`: avisa al responsable de plataforma y mira [node-loss.md](./node-loss.md) si se perdió un nodo.
- Si sospechas abuso o inundación: sigue [security-incident.md](./security-incident.md).

## 6. Verificación de la recuperación

```sh
kubectl -n store-data exec deploy/rabbitmq -- \
  rabbitmqctl list_queues name type messages messages_ready messages_unacknowledged consumers
kubectl -n store get pods -o wide
curl -fsS https://store.<env>.example.com/readyz
```

Lo esperado: el número de consumidores coincide con las réplicas del Deployment, los mensajes listos tienden a cero, los sin confirmar vuelven a su línea base, la DLQ tiene un destino acordado y no hay alertas de 5xx ni de burn-rate por latencia. Anota cuánto duró el incidente y cuántos mensajes se reprocesaron.
