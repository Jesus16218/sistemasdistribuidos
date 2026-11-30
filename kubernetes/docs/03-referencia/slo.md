# Objetivos de nivel de servicio (SLO) y política de alertas

**Estado:** son objetivos y una política propuestos. No medí estos valores ni
verifiqué las reglas de alerta. Las reglas viven en
`deploy/platform/observability/` (PrometheusRule/alertas de
Grafana gestionadas por Flux). **En dev-lite la Fase 6 está suspendida**: no
hay PrometheusRule ni dashboards; estos SLO solo aplican al perfil HA/prod.
Mira [dev-lite-profile.md](dev-lite-profile.md). En tu perfil ultra-lite de 2
GB nada de esto se midió: queda para cuando tengas más RAM. Confirma en el
clúster los nombres que hay realmente:

```sh
kubectl -n observability get prometheusrules -o wide
kubectl -n observability get configmaps -o wide | grep -i dashboard
```

## 1. SLI y SLO (propuestos, aún no medidos)

| Servicio / SLI | Definición | Objetivo | Ventana | Presupuesto de errores |
|---------------|------------|--------|--------|--------------|
| Disponibilidad del Ingress (web + api) | peticiones no-5xx / todas las peticiones en el Ingress | **99.9%** | 30 días móviles | 0.1% ≈ 43.2 min/mes o ~4.3k peticiones fallidas por cada 4.3M |
| Latencia de lectura del catálogo en la API | p95 de la duración de `GET /api/...` | **< 200 ms** | 30 días móviles | <= 0.1% de peticiones por encima del objetivo (ajustar tras la línea base) |
| Latencia de cola de la API | p99 de la duración | < 500 ms | 30 días móviles | solo aviso |
| Latencia de la cola del worker | tiempo desde publicar hasta el ack, p95 | < 60 s | 7 días móviles | alertas de backlog en `deploy/platform/observability/` |
| Tasa de DLQ | mensajes en DLQ / mensajes publicados | < 0.1% | 7 días móviles | cualquier DLQ sostenida > 0 se investiga |
| Durabilidad de datos | RPO de MariaDB/MongoDB (ver [backup-restore.md](./backup-restore.md)) | objetivo de 1 h | por simulacro de restauración | medido durante el simulacro que corres tú |

Ejemplos de expresiones de métricas que usan las reglas (adapta los nombres de
etiquetas a la instrumentación de `application/index.js` y `web/nginx.conf`):

```promql
# SLI de disponibilidad
sum(rate(http_requests_total{namespace="store",code!~"5.."}[5m]))
/
sum(rate(http_requests_total{namespace="store"}[5m]))

# SLI de latencia
histogram_quantile(0.95,
  sum by (le) (rate(http_request_duration_seconds_bucket{namespace="store",route="catalog"}[5m])))

# Señal de cola acumulada
sum(rabbitmq_queue_messages_ready{namespace="store-data"})
```

Son solo ejemplos; las definiciones válidas son las reglas de
`deploy/platform/observability/`.

## 2. Política del presupuesto de errores

- La quema se consume con peticiones malas, 5xx y latencias por encima del SLO.
- **< 50% consumido:** despliegues normales de funcionalidades por el flujo
  habitual de Flux.
- **50-75% consumido:** congela cambios arriesgados; los despliegues necesitan
  revisión de SRE/plataforma; prioriza arreglos de fiabilidad.
- **> 75% consumido:** solo arreglos de fiabilidad/seguridad; no promuevas
  funcionalidades a prod.
- **100% consumido:** revisión del incidente, postmortem sin culpables y un
  plan por escrito para recuperar presupuesto antes de volver a promover
  cambios.
- Los incidentes de seguridad se imponen a esta política: mira
  [runbooks/security-incident.md](./runbooks/security-incident.md).

## 3. Alertas por quema con múltiples ventanas

Usa dos ventanas por cada tasa de quema (una larga para confirmar, una corta
para avisar rápido). Los umbrales de abajo son la política estándar de
burn-rate adaptada a un presupuesto mensual de 99.9%; los nombres de reglas son
ejemplos para buscar en `deploy/platform/observability/`
(`StoreAvailabilityFastBurn`, `StoreAvailabilitySlowBurn`,
`StoreLatencyFastBurn`, `StoreQueueBacklog`, `GaleraQuorumLost`).

| Gravedad | Tasa de quema | Ventana larga / presupuesto consumido | Ventana corta | Acción |
|----------|-----------|-------------------------------|--------------|--------|
| Aviso urgente (crítico) | 14.4x | 1 h / 2% | 5 m | Despierta a la guardia; para el cutover/despliegues; sigue [runbooks/deploy.md](./runbooks/deploy.md) o [rollback.md](./runbooks/rollback.md) |
| Aviso urgente (crítico) | 6x | 6 h / 5% | 30 m | Avisa a la guardia; investiga la degradación sostenida |
| Ticket (aviso) | 3x | 24 h / 10% | 2 h | Crea ticket el siguiente día laborable; revisa el presupuesto de errores |
| Ticket (aviso) | 1x | 72 h / 10% | 6 h | Ticket: quema lenta, el presupuesto se agotará en ~30 días |

Las dos ventanas deben superar el umbral antes de que salte la alerta. Ejemplo
de forma de expresión para aviso urgente (nombres de métricas de ejemplo):

```promql
(
  sum(rate(http_requests_total{code=~"5.."}[1h])) / sum(rate(http_requests_total[1h])) > 0.0144
  and
  sum(rate(http_requests_total{code=~"5.."}[5m])) / sum(rate(http_requests_total[5m])) > 0.0144
)
```

Aplica la misma forma al SLI de latencia y usa las alertas ya existentes de
cola/Galera para los síntomas de la ruta de datos. Alertmanager (o Grafana)
envía los avisos críticos a Slack/PagerDuty con los secretos descritos en
[secrets-and-access.md](./secrets-and-access.md).

## 4. Comprobaciones externas de caja negra

Nagios se queda **fuera** del cluster (Fase 6.6) y comprueba: HTTP del ingress,
caducidad de TLS y alcance de la API de Kubernetes. No debe duplicar las
alertas de métricas internas. Traslada las comprobaciones de
`nagios/architecture.cfg` a los hosts reales `store.dev.example.com` /
`store.example.com` (manual).

## 5. Validación tras la migración (la haces tú)

- Confirma que existen las reglas de alerta:
  `kubectl -n observability get prometheusrules`.
- Provoca una brecha controlada en dev durante un experimento de chaos de
  [chaos-kubernetes.md](./chaos-kubernetes.md) y comprueba que llegan los
  avisos y tickets.
- Mide el p95 y la disponibilidad durante el periodo de estabilización (soak)
  del cutover y sustituye los objetivos propuestos por valores aceptados.
- Registra MTTD/MTTR y la quema de presupuesto por incidente en el registro de
  cambios/incidentes.

Al escribir este documento no se validó nada. Tampoco en el perfil ultra-lite
de 2 GB: esto queda para cuando tengas más RAM.
