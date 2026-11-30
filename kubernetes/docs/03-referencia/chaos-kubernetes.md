# Experimentos de chaos en Kubernetes (traslado de `resilience-lab/`)

**Estado:** aquí solo tienes las definiciones de los experimentos y el
procedimiento. **No ejecuté ninguno de los experimentos que siguen.** Tú
instalas Chaos Mesh o Litmus y los corres después de la migración. Empieza
**siempre en dev**, y nunca en prod sin una ventana de cambio firmada y un
rollback probado
([../runbooks/rollback.md](runbooks/rollback.md)).

> **Perfil actual: `dev-lite` (1 VM / 8 GB).** Mira
> [dev-lite-profile.md](dev-lite-profile.md). Hay 1 réplica por capa, la Fase 6
> (LGTM/alertas) está saltada y no hay HA: los experimentos de drenaje de nodo,
> quórum 2/3 y failover aparecen como **N/A** más abajo. Con 1 réplica, un
> `pod-kill` produce downtime breve: mide el tiempo de recuperación, no el
> objetivo de disponibilidad 99.9%.

> En tu perfil ultra-lite de 2 GB nada de esto se corrió: queda para cuando
> tengas más RAM.

## Cómo se corresponde con el laboratorio de resiliencia de Compose

| Escenario en Compose (`resilience-lab/TEST-PLAN.md`) | Equivalente en Kubernetes | Herramienta |
|--------------------------------------------------|------------------------|------|
| Parar/matar/pausar el contenedor `web`/`app` | Pod kill / container kill en los Deployments de `store` | Chaos Mesh `PodChaos` |
| Parar el master del LB / failover de VIP (VRRP) | Drenaje de nodo o failover del VIP de ingress/MetalLB; los endpoints del Service quitan el pod | `kubectl drain` o Litmus `node-drain` |
| Latencia, pérdida y partición de red (app ↔ DB, Galera partido en dos) | NetworkChaos `partition` / `delay` / `loss` entre `store` y `store-data` | Chaos Mesh `NetworkChaos` |
| Estrés de CPU/memoria, presión de disco | StressChaos en pods de api/worker | Chaos Mesh `StressChaos` |
| Parar un nodo de Galera / pérdida de quórum | Matar 2 de 3 pods de Galera; verificar que las escrituras fallan cerradas (**N/A en dev-lite**: 1 instancia, ver §5) | `PodChaos` `fixed-percent` |
| Limpiar caché + carga (`/cache/clear`) | `FLUSHALL` de Redis más un generador de carga externo | `kubectl exec` + k6/JMeter (lo corres tú) |
| Compuesto: carga + caída de nodo + limpieza de caché | Combina lo anterior con cuidado, un experimento cada vez en dev | Chaos Mesh + k6 |

## Hipótesis común y umbrales de SLO

Para **cada** experimento: describe primero el estado estable, inyecta la
falla, compara, recupera y anota lo que viste. Objetivos (de
[slo.md](./slo.md), propuestos y aún no medidos):

- Disponibilidad >= **99.9%** durante la ventana del experimento (peticiones
  no-5xx / total en el Ingress) — **solo en el perfil HA de 3 nodos**; en
  dev-lite registra el downtime y el tiempo de recuperación.
- p95 de latencia < **200 ms** para lecturas del catálogo; p99 < 500 ms.
- Sin divergencia de datos entre nodos de Galera o miembros del replica-set de
  MongoDB.
- Sin crecimiento sostenido de la cola/DLQ por encima de los umbrales de
  [../runbooks/queue-backlog.md](runbooks/queue-backlog.md).
- MTTD/MTTR y quema del error budget **N/A en dev-lite** (Fase 6 saltada):
  toma los tiempos de `kubectl get pods -w` y de los logs; en el perfil HA se
  leen de Grafana/Alertmanager.

Criterios para parar: cualquier aviso por burn-rate, split-brain, pérdida de
datos o no recuperarte en 10 minutos → aborta y sigue el runbook correspondiente.

## 0. Antes de empezar (lo haces tú)

```sh
kubectl get nodes -o wide                     # 1 nodo Ready en dev-lite
flux get kustomizations -A                    # observability-configs suspendida; resto Ready
kubectl -n store get pods -o wide             # 1 pod por Deployment
kubectl -n store-data get pods -o wide        # 1 MariaDB, 1 MongoDB, 1 RabbitMQ
kubectl get pods -n chaos-mesh -o wide        # Chaos Mesh instalado por ti
```

Ajusta los selectores de etiquetas de más abajo a las etiquetas que realmente
usa `deploy/base/` (los ejemplos usan `app=api`, `app=worker`, `app=mariadb`,
`app=redis`). Si quieres, crea un namespace `chaos-testing` aparte para los
experimentos. Todos los manifiestos de abajo los aplicas tú; yo solo los dejo
escritos.

## 1. Pod kill (resiliencia de web/API)

```sh
cat <<'EOF' | kubectl apply -f -
apiVersion: chaos-mesh.org/v1alpha1
kind: PodChaos
metadata:
  name: kill-api
  namespace: store
spec:
  action: pod-kill
  mode: one
  gracePeriod: 0
  selector:
    namespaces: [store]
    labelSelectors:
      app.kubernetes.io/name: api
EOF
```

Lo esperado: el Deployment recrea el pod y los endpoints del Service convergen.
En dev-lite hay **1 sola réplica**, así que habrá downtime breve: regístralo y
comprueba el tiempo de recuperación (no aplica el objetivo 99.9%). Para
verificarlo:

```sh
kubectl -n store get pods -o wide
for d in web api worker; do kubectl -n store rollout status deploy/$d --timeout=5m; done
curl -fsS http://<metalbl-ip>/healthz
kubectl -n store port-forward svc/api 8080:8080 &
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
kubectl delete podchaos kill-api -n store
```

## 2. Node drain (pérdida de un nodo del scheduler) — **N/A en dev-lite**

Con 1 nodo, `cordon`/`drain` no es un failover: es una caída total del cluster
(y etcd deja de estar disponible). No lo ejecutes en el perfil de 8 GB.

Solo en el perfil HA de 3 nodos:

```sh
kubectl cordon <node>
kubectl drain <node> --ignore-daemonsets --grace-period=60
kubectl get pods -A -o wide --field-selector spec.nodeName=<node>
kubectl -n kube-system get pods -l component=etcd -o wide
kubectl uncordon <node>
```

Lo esperado: los pods se reprograman, etcd mantiene el quórum (2/3) y no se
pierde la mayoría. Mira [../runbooks/node-loss.md](runbooks/node-loss.md).
Con volúmenes de Longhorn de una sola réplica en dev, los pods de datos pueden
necesitar recuperación manual: si un pod de datos falla, no lo des por bueno.

## 3. Partición de red (API ↔ capa de datos)

```sh
cat <<'EOF' | kubectl apply -f -
apiVersion: chaos-mesh.org/v1alpha1
kind: NetworkChaos
metadata:
  name: partition-api-data
  namespace: store
spec:
  action: partition
  mode: all
  direction: both
  duration: 2m
  selector:
    namespaces: [store]
    labelSelectors:
      app.kubernetes.io/name: api
  target:
    namespaces: [store-data]
    labelSelectors:
      app.kubernetes.io/name: mariadb
EOF
```

Lo esperado: `/readyz` empieza a fallar en vez de servir datos obsoletos; las
peticiones fallan rápido en lugar de quedarse colgadas; las alertas saltan y se
recuperan al terminar `duration`. Variantes: `action: delay` con latencia o
`action: loss` con un porcentaje de pérdida, para sacar a la luz timeouts
ausentes o tormentas de reintentos (retry storms). Limpia con
`kubectl delete networkchaos partition-api-data -n store`.

## 4. Presión de recursos (CPU/memoria)

```sh
cat <<'EOF' | kubectl apply -f -
apiVersion: chaos-mesh.org/v1alpha1
kind: StressChaos
metadata:
  name: stress-api
  namespace: store
spec:
  mode: one
  duration: 3m
  selector:
    namespaces: [store]
    labelSelectors:
      app.kubernetes.io/name: api
  stressors:
    cpu:
      workers: 2
      load: 80
    memory:
      size: 128Mi
EOF
```

Lo esperado: los limits/requests protegen a los vecinos; el HPA puede subir a
2 réplicas (techo de dev-lite); el p95 se mide con el generador de carga. En
dev-lite no hay alerta de SLO (Fase 6 saltada). En un host de 8 GB, limita los
stressors y para si los nodos pasan a `NotReady`. Limpia con
`kubectl delete stresschaos stress-api -n store`.

## 5. Pérdida de quórum de Galera — **N/A en dev-lite**

Matar 2 de 3 pods (`value: "66"`) solo aplica al perfil HA de 3 nodos. En
dev-lite hay **1** instancia de MariaDB y `wsrep_cluster_size = 1`: no hay
quórum que perder ni forma de probar split-brain.

Alternativa ejecutable en dev-lite: mata el único pod de MariaDB y comprueba
que las escrituras fallan cerradas (`/readyz` deja de estar OK) y que el
operador lo recrea sin divergencia:

```sh
kubectl -n store-data get pods -l app.kubernetes.io/name=mariadb
kubectl -n store-data delete pod <mariadb-pod>
kubectl -n store-data rollout status statefulset/mariadb --timeout=10m
kubectl -n store-data exec <mariadb-pod> -- mariadb -e "SHOW STATUS LIKE 'wsrep_cluster_size';"
# esperado en dev-lite: 1
```

No hagas force-bootstrap de un nodo obsoleto; la recuperación sigue la sección
1.3 de [../backup-restore.md](backup-restore.md) (versión 1 réplica).

## 6. Limpiar caché + carga (protección contra stampede)

```sh
kubectl -n store-data exec <redis-pod> -- redis-cli FLUSHALL
# Generador de carga que lanzas tú, p. ej.: k6 run load.js   (no ejecutado aquí)
kubectl -n store-data exec <redis-pod> -- redis-cli INFO stats | grep keyspace
```

Lo esperado: un aumento breve de latencia y un pico de consultas a MariaDB; un
solo worker consume `catalog.refresh` y vuelve a llenar la caché. Compara
latencias con el generador de carga y con `redis-cli INFO stats`. El dashboard
de cache-hit-rate no está disponible en dev-lite (Fase 6 saltada).

## 7. Cómo registrar los resultados

De cada experimento anota: hora de inicio y fin, métricas del estado estable,
falla inyectada, si la hipótesis se cumplió o no, alertas que viste,
MTTD/MTTR, quema del error budget, pasos de rollback que usaste y acciones
posteriores. En dev-lite, MTTD/MTTR se mide con timestamps de
`kubectl get pods -w` y logs; no hay burn-rate ni alertas de Grafana. Que un
experimento falle también es un resultado válido: anótalo como tarea pendiente
en vez de bajar el SLO en silencio.

**Recuerda:** estos experimentos los corres tú después de la migración. Al
escribir este documento no se ejecutó ninguna prueba de carga, ningún
experimento de Chaos ni ninguna medición de SLO. Y en tu perfil ultra-lite de
2 GB tampoco: queda para cuando tengas más RAM.
