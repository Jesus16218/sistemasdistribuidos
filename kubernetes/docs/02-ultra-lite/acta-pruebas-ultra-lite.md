# Acta de las pruebas que hice yo — Perfil ultra-lite (2 GB)

> **Este archivo me sirve de plantilla y de acta a la vez.** Para cada prueba anoté la hipótesis, los comandos que lancé, lo que vi de verdad, mi conclusión y la evidencia. Si repito la validación, copio este archivo, cambio la fecha y relleno los resultados nuevos.

## La ficha que anoté

| Dato | Valor que yo observé |
|---|---|
| Fecha de inicio (UTC) | `2026-11-30T00:53:23Z` |
| Fecha de fin (UTC) | `2026-11-30T00:57:16Z` |
| Quién ejecutó | Yo, desde WSL Ubuntu como `root`, sobre el workspace `kubernetes/` |
| Cluster | K3s `v1.37.2+k3s1`, 1 nodo `jhernandez` `Ready` |
| Cliente kubectl | `v1.34.1`, Kustomize `v5.7.1` |
| RAM al inicio | 1904 MiB totales / 500 MiB disponibles |
| RAM al final | 1904 MiB totales / 541 MiB disponibles |
| URL de entrada que usé | `http://172.20.212.49/` (Ingress Traefik) |
| Perfil | `ultra-lite`: 1 pod por dato, HPA tope 2, sin Terraform/Flux/LGTM/Wazuh |

---

## Prueba 1 — P0.1: sondas y respuestas HTTP

**Mi hipótesis:** espero que el Ingress sirva la web y que la API responda `/healthz` y `/readyz` con HTTP 200 y un cuerpo JSON claro.

**Comandos que lancé:**

```bash
BASE=http://172.20.212.49
curl -s -o /tmp/h -w "HTTP %{http_code}\n" "$BASE/api/healthz"; cat /tmp/h
curl -s -o /tmp/r -w "HTTP %{http_code}\n" "$BASE/api/readyz"; cat /tmp/r
curl -s -o /dev/null -w "HTTP %{http_code}\n" "$BASE/"
```

**Lo que observé:**

| Petición | Código | Cuerpo |
|---|---|---|
| `/api/healthz` | 200 | `{"status":"ok"}` |
| `/api/readyz` | 200 | `{"status":"ready"}` |
| `/` | 200 | páginas estáticas de nginx |

**Mi conclusión:** ✅ **PASÓ**.

---

## Prueba 2 — P0.2: configuración 12-factor e imágenes

**Mi hipótesis:** espero no encontrar hosts de ejemplo metidos en el código, sino variables inyectadas por ConfigMaps/Secrets, e imágenes locales con `imagePullPolicy: Never` y usuario no root.

**Comandos que lancé:**

```bash
kubectl -n store get cm store-config -o jsonpath='{.data}'
kubectl -n store get cm web-config -o jsonpath='{.data}'
kubectl -n store get deploy -o jsonpath='{range .items[*]}{.metadata.name}{" image="}{.spec.template.spec.containers[0].image}{" pull="}{.spec.template.spec.containers[0].imagePullPolicy}{"\n"}{end}'
grep -n 'USER' application/Dockerfile worker/Dockerfile web/Dockerfile
```

**Lo que observé:**

- `DB_HOST=mariadb-proxy.store-data.svc.cluster.local`, `MONGO_HOSTS=mongodb.store-data.svc.cluster.local:27017`, `REDIS_SENTINEL_HOSTS=redis-sentinel.store-data.svc.cluster.local:26379`, `API_UPSTREAM=api.store.svc.cluster.local:8080`. No apareció `example.com` ni ningún host de Compose entre los valores.
- `OTEL_ENABLED=false` y `OTEL_EXPORTER_OTLP_ENDPOINT=""`.
- Las 3 imágenes: `store-api:ultra-lite`, `store-web:ultra-lite`, `store-worker:ultra-lite`, todas con `pull=Never`.
- Usuarios: API y worker `USER 10001:10001`, web `USER 101:101`.

**Mi conclusión:** ✅ **PASÓ**. La excepción P0.3 (GHCR) me parece justificada: el registro privado devuelve `denied`, por eso las imágenes son locales.

---

## Prueba 3 — Revisión estática de manifiestos y scripts

**Mi hipótesis:** espero que los 19 overlays rendericen sin error y que los scripts y el código Node pasen la comprobación de sintaxis.

**Comandos que lancé:**

```bash
for d in $(find deploy clusters -name kustomization.yaml -exec dirname {} \; | sort -u); do
  kubectl kustomize "$d" >/dev/null || echo "FALLO $d"
done
bash -n scripts/k3s-ultra-lite.sh
bash -n web/docker-entrypoint.sh
node --check application/index.js
node --check worker/index.js
(cd application && npm test)
```

**Lo que observé:** `overlays_kustomize_fail=0` sobre 19 raíces; `bash_script=OK`, `bash_entrypoint=OK`, `node_api=OK`, `node_worker=OK`. `npm test` terminó con `fail 0 / cancelled 0 / skipped 0 / todo 0` en 18 ms. Miré también si había archivos `*.test.js`: no los hay. La orden pasa porque no hay suites unitarias, no porque haya tests escritos.

**Mi conclusión:** ✅ **PASÓ**, con la salvedad que acabo de explicar.

---

## Prueba 4 — P3.2/P3.3: review asíncrona, idempotencia y persistencia

**Mi hipótesis:** espero que la API responda `queued` sin escribir directamente en MongoDB, que el worker consuma `reviews.created`, que una clave de idempotencia repetida no duplique la review y que las colas queden a cero.

**Comandos que lancé:**

```bash
curl -fsS -X POST "$BASE/api/products/ST-001/reviews" \
  -H 'Content-Type: application/json' \
  -H 'x-idempotency-key: acta-prueba-001' \
  -d '{"reviewer":"acta","rating":4,"comment":"prueba registrada"}'
sleep 5
curl -fsS "$BASE/api/products/ST-001/reviews"
# repetí exactamente la misma petición con la misma clave
mq=$(kubectl -n store-data get pods -o name | grep rabbitmq | head -1 | cut -d/ -f2)
kubectl -n store-data exec "$mq" -- rabbitmqctl list_queues name messages_ready
```

**Lo que observé:**

- La primera respuesta fue `{"id":"acta-prueba-001","status":"queued"}`. Me fijé en que el `id` es la clave de idempotencia que envié.
- Al leer los reviews, el primero era `{"comment":"prueba registrada","createdAt":"2026-11-30T00:53:47.064Z","rating":4,"reviewer":"acta"}`. Lo escribió el worker, no la API.
- Al repetir la misma petición, la respuesta fue idéntica y `grep -o "prueba registrada" | wc -l` devolvió **1**: no hay duplicado.
- Colas: `catalog.refresh 0`, `catalog.dlq 0`, `catalog.changed 0`, `reviews.dlq 0`, `reviews.created 0`.

**Mi conclusión:** ✅ **PASÓ**.

---

## Prueba 5 — P3.3: caché, `catalog.refresh` y protección contra avalancha

**Mi hipótesis:** espero que, al vaciar Redis, la siguiente lectura publique `catalog.refresh`, el worker repueble la clave y la caché vuelva a tener los 10 productos con su TTL.

**Comandos que lancé:**

```bash
r=$(kubectl -n store-data get pods -o name | grep 'pod/redis-' | head -1 | cut -d/ -f2)
kubectl -n store-data exec "$r" -- redis-cli DBSIZE
kubectl -n store-data exec "$r" -- redis-cli FLUSHALL
kubectl -n store-data exec "$r" -- redis-cli DBSIZE
curl -fsS "$BASE/api/products/cheapest" >/dev/null
sleep 5
kubectl -n store-data exec "$r" -- redis-cli DBSIZE
kubectl -n store-data exec "$r" -- redis-cli TTL store:products:cheapest
```

**Lo que observé:** en una primera pasada, `DBSIZE` era 0 incluso antes del `FLUSHALL`: el TTL de 60 s ya había vencido. Por eso repetí la prueba seguida. En la segunda: `DBSIZE=1` → `FLUSHALL` → `DBSIZE=0` → petición GET → `DBSIZE=1` → `TTL=54`. Desde el worker confirmé además el contenido con el cliente Sentinel: `cache_present=true items=10`.

**Mi conclusión:** ✅ **PASÓ**. Anoté el matiz del TTL para no dar por buena una medición que no lo era.

---

## Prueba 6 — P2.5: NetworkPolicies (caminos permitidos y bloqueados)

**Mi hipótesis:** `web` debe poder hablar con `api`, `api` con MongoDB y `worker` con RabbitMQ; en cambio, `web` **no** debería llegar a MariaDB aunque sepa el nombre DNS.

**Comandos que lancé:**

```bash
kubectl -n store exec deploy/web -- sh -c 'nc -z -w 3 api.store.svc.cluster.local 8080 && echo PERMITIDO || echo BLOQUEADO'
kubectl -n store exec deploy/web -- sh -c 'nc -z -w 3 mariadb-proxy.store-data.svc.cluster.local 3306 && echo PERMITIDO || echo BLOQUEADO'
kubectl -n store exec deploy/api -- sh -c 'nc -z -w 3 mongodb.store-data.svc.cluster.local 27017 && echo PERMITIDO || echo BLOQUEADO'
kubectl -n store exec deploy/worker -- sh -c 'nc -z -w 3 rabbitmq.store-data.svc.cluster.local 5672 && echo PERMITIDO || echo BLOQUEADO'
```

**Lo que observé:** `web→api PERMITIDO`, `web→mariadb BLOQUEADO`, `api→mongo PERMITIDO`, `worker→rabbit PERMITIDO`.

**Mi conclusión:** ✅ **PASÓ**. Hay 9 NetworkPolicies en `store` y 7 en `store-data`; el `default-deny-egress` hace lo que debe.

---

## Prueba 7 — P2.3 y P7.4: recursos, probes, HPA/PDB y endurecimiento

**Mi hipótesis:** espero encontrar sondas, límites, HPA con techo 2, PDB y contenedores `non-root`, con sistema de archivos de solo lectura y capacidades eliminadas.

**Comandos que lancé:**

```bash
kubectl -n store get hpa,pdb
kubectl -n store get deploy -o jsonpath='{range .items[*]}{.metadata.name}{" nonroot="}{.spec.template.spec.securityContext.runAsNonRoot}{" ro="}{.spec.template.spec.containers[0].securityContext.readOnlyRootFilesystem}{" drop="}{.spec.template.spec.containers[0].securityContext.capabilities.drop}{"\n"}{end}'
kubectl auth can-i delete pods -n store --as=system:serviceaccount:default:default
```

**Lo que observé:**

- HPA: api `cpu: 10%/85%` 1 réplica, web `5%/85%` 1, worker `19%/85%` **2 réplicas**. `maxReplicas=2` en los tres.
- PDB: `maxUnavailable=1`, `allowed disruptions=1` para api, web y worker.
- `api nonroot=true ro=true drop=["ALL"]`; `web` y `worker` idénticos.
- RBAC: la cuenta de servicio `default` **no** puede borrar pods (`no`).

**Mi conclusión:** ✅ **PASÓ para lo que este perfil incluye**. Aclaro que los namespaces no llevan etiquetas de Pod Security Admission `restricted`: en ultra-lite solo está el `securityContext` de los pods. Por eso no marco la parte completa de P7.4, ni kube-bench, Wazuh ni TLS.

---

## Prueba 8 — P8.2 experimento 1: matar el pod de `web`

**Mi hipótesis:** el Deployment debería recrear el pod en pocos segundos y el Ingress volver a servir la web, con un corte breve.

**Comandos que lancé:**

```bash
old=$(kubectl -n store get pods -l app.kubernetes.io/name=web -o jsonpath='{.items[0].metadata.name}')
t0=$(date +%s)
kubectl -n store delete pod "$old" --wait=false
# bucle hasta que el pod nuevo esté en Running
curl -s -o /dev/null -w '%{http_code}' http://172.20.212.49/
kubectl -n store rollout status deploy/web --timeout=2m
```

**Lo que observé:** pasó de `web-5b7974fbbb-dzfrx` a `web-5b7974fbbb-4htwr`, **3 s hasta `Running`**. Justo en ese momento la web devolvió **503** porque todavía no había superado el readiness; `rollout status` acabó bien al instante y el estado final fue 200.

**Mi conclusión:** ✅ **PASÓ** (recuperación con un corte breve; el 99.9% no aplica aquí).

---

## Prueba 9 — P8.2 experimento 2: matar el pod de `api`

**Lo que observé:** `api-55b8645fcd-gz45p` → `api-55b8645fcd-2sf9w`, **19 s hasta `Ready`**. Conté **0 muestras con 503** durante el bucle y el `/api/healthz` final devolvió 200. `rollout status` terminó bien.

**Mi conclusión:** ✅ **PASÓ**. Tardó más que `web` porque la API tiene que reconectar MariaDB, MongoDB, Redis y RabbitMQ antes de `readyz`.

---

## Prueba 10 — P8.2 experimento 3: matar el pod de `worker`

**Lo que observé:** `worker-6658cbd787-6rhcd` → `worker-6658cbd787-bz88b`, **2 s hasta `Ready`**. El despliegue terminó 2/2 (el HPA ya tenía dos réplicas) y las cinco colas quedaron a 0 mensajes.

**Mi conclusión:** ✅ **PASÓ**.

---

## Prueba 11 — P8.2 experimento 4: matar el único MariaDB

**Mi hipótesis:** al caer la base de datos, `/readyz` debe fallar cerrado en vez de servir datos viejos; el pod tiene que volver con su PVC y el catálogo seguir completo.

**Comandos que lancé:**

```bash
m=$(kubectl -n store-data get pods -o name | grep mariadb | head -1 | cut -d/ -f2)
kubectl -n store-data delete "$m" --wait=false
sleep 3
curl -s -o /tmp/ready -w '%{http_code}' "$BASE/api/readyz"; cat /tmp/ready
# bucle hasta ready=true
kubectl -n store-data exec "$new" -- sh -c 'mariadb -u root -p"$pw" -N -e "SELECT COUNT(*) FROM store.products"'
```

**Lo que observé:**

- Durante la caída: `readyz=503` con cuerpo `{"status":"not_ready","error":"Dependency check failed"}` y `/api/products/cheapest=503`.
- `mariadb-77894f46d-k45qw` → `mariadb-77894f46d-qgcmv`, **15 s hasta `Ready`**.
- Tras recuperarse: `readyz=200` con `{"status":"ready"}` y `SELECT COUNT(*)` devolvió **12 productos**.

**Mi conclusión:** ✅ **PASÓ**. No marco quórum 2/3 ni split-brain: aquí solo hay una instancia, así que esa parte del plan es N/A.

---

## Prueba 12 — P8.3: backup lógico local (sin S3)

**Mi hipótesis:** debo poder exportar el catálogo, los reviews y la topología de RabbitMQ con las herramientas que ya hay dentro de los pods.

**Lo que observé:**

| Elemento | Comando que yo usé | Evidencia real |
|---|---|---|
| Catálogo | `mariadb-dump -u root … store` | 3403 bytes, `CREATE TABLE` 1, `INSERT INTO` 1, guardado en `/tmp/acta-backups/catalog.sql` |
| Reviews | `mongodump --db store_reviews` | 5 archivos dentro de `/tmp/acta-mongodump/store_reviews` |
| RabbitMQ | `rabbitmqctl list_queues / list_exchanges` | 5 colas quorum durable con DLQ declarada; exchange `store.events` tipo `topic` |

Corregí una orden intermedia en la que se me olvidó entrecomillar `CREATE TABLE`; el recuento de arriba es el de la orden ya corregida.

**Mi conclusión:** 🟡 **PARCIAL**. Hice los vuelcos, pero **no hice una restauración real ni medí RTO/RPO**: para eso habría que parar api y worker, restaurar y volver a escalar. Lo dejo como siguiente paso pendiente.

---

## Prueba 13 — Perfil de carga del `resilience-lab` (prueba rápida + efecto caché)

**Mi hipótesis:** espero latencias bajas cuando la caché acierte y un aumento claro cuando falle, sin que la memoria pase de los 2 GB.

**Comandos que lancé:**

```bash
for i in $(seq 1 20); do curl -s -o /dev/null -w '%{time_total}' "$BASE/api/products/cheapest"; done
curl -fsS -X POST "$BASE/api/cache/clear" >/dev/null
# medí la petición siguiente (miss) y la inmediatamente posterior (hit)
```

**Lo que observé:**

- 20 peticiones seguidas: **min 2 ms, max 18 ms, media 4 ms**.
- Tras limpiar la caché: **miss 39 ms, hit 4 ms**.
- HPA después de la carga: api 10%, web 5%, worker 19% con 2 réplicas; ningún pod nuevo.
- Memoria al final: 1439 MiB usados / 464 MiB disponibles.

**Mi conclusión:** ✅ **PASÓ**. No hice pruebas de pico, de resistencia prolongada ni de estrés de CPU/memoria: con 2 GB y sin un generador de carga dedicado, quedan fuera de este perfil.

---

## Prueba 14 — GitOps lite: GitHub + Flux y corrección de drift

**Mi hipótesis:** puedo cumplir la Fase 5 en su versión reducida: subir los manifiestos a GitHub, instalar solo dos controladores de Flux y comprobar que el clúster corrige un cambio manual sin tumbar los servicios ni pasar de 2 GB.

**Comandos que lancé:**

```bash
git commit -m "Añadir perfil kubernetes ultra-lite y GitOps minimo para 2 GB"
git push https://github.com/Jesus16218/sistemasdistribuidos.git main
flux install --components=source-controller,kustomize-controller
kubectl apply -f clusters/ultra-lite/flux.yaml
flux reconcile kustomization ultra-lite --with-source
flux get sources git -A
flux get kustomizations -A
kubectl -n store label deployment/web drift-test=yes --overwrite
flux reconcile kustomization ultra-lite --with-source
kubectl -n store get deploy web -o jsonpath='{.metadata.labels.drift-test}'
```

**Lo que observé:**

- El push por SSH falló (`Permission denied (publickey)`), pero por HTTPS con el token guardado funcionó. El commit quedó como `21399f3` en `main`.
- `source-controller` y `kustomize-controller` en `Running`, sin reinicios.
- `GitRepository/ultra-lite` **Ready** en `main@sha1:21399f3f`; `Kustomization/ultra-lite` **Ready** con `Applied revision: main@sha1:21399f3f`.
- `flux logs --level=error -A`: sin errores.
- Puse `drift-test=yes` a mano en `deploy/web`; tras el reconcile la etiqueta desapareció.
- Después: todos los pods `Running`/`Completed`, `web=200`, `healthz=200`.
- Memoria: antes 507 MiB disponibles, después 451 MiB disponibles.

**Mi conclusión:** ✅ **PASÓ** para la versión lite. El plan completo sigue sin cubrirse: no hay SOPS, notificaciones ni promoción dev→prod, y las imágenes de la app siguen siendo las `.tar` locales porque el manifiesto mantiene `imagePullPolicy: Never`. Flux reconcilia configuración, no imágenes.

---

## El resumen que firmo

| # | ID del plan | Prueba | Veredicto que yo anoto |
|---|---|---|---|
| 1 | P0.1 | `/healthz`, `/readyz`, web | ✅ PASÓ |
| 2 | P0.2 | Config 12-factor, imágenes locales, non-root | ✅ PASÓ |
| 3 | P0.1/P4.1 | Kustomize, `bash -n`, `node --check`, `npm test` | ✅ PASÓ (sin suites unitarias) |
| 4 | P3.2/P3.3 | Review async + idempotencia | ✅ PASÓ |
| 5 | P3.3 | Caché + `catalog.refresh` | ✅ PASÓ |
| 6 | P2.5 | NetworkPolicies | ✅ PASÓ |
| 7 | P2.3/P7.4 | Recursos, HPA/PDB, securityContext, RBAC | ✅ PASÓ (parcial P7.4) |
| 8 | P8.2 | Pod-kill de web | ✅ PASÓ (3 s, 503 breve) |
| 9 | P8.2 | Pod-kill de api | ✅ PASÓ (19 s) |
| 10 | P8.2 | Pod-kill de worker | ✅ PASÓ (2 s) |
| 11 | P8.2 | Muerte de MariaDB | ✅ PASÓ (503 → 15 s → 12 productos) |
| 12 | P8.3 | Backup lógico | 🟡 PARCIAL (falta restore drill) |
| 13 | resilience-lab | Smoke y efecto caché | ✅ PASÓ (media 4 ms, miss 39 ms) |
| 14 | P5.1 | GitHub + Flux lite y corrección de drift | ✅ PASÓ (revisión `21399f3f`) |

**Estado final que comprobé:** todos los pods `Running` o `Completed`; api 1/1, web 1/1, worker 2/2; MariaDB, MongoDB, RabbitMQ, Redis y Sentinel 1/1; las cinco colas a 0; `web=200` y `healthz=200`. Al terminar las 13 pruebas originales había 541 MiB disponibles; con Flux instalado quedan 451 MiB. No dejé ningún experimento activo.

## Lo que marco N/A y por qué

- **Fase 1 (Terraform):** sigue N/A: no tengo VMs ni backend remoto. El workflow de Terraform solo deja constancia de eso.
- **Fase 4 (GitHub Actions) y Fase 5 (Flux), versión lite:** sí se activaron (prueba 14). Quedan fuera SOPS, las notificaciones, la promoción dev→prod por PR y el consumo de imágenes desde GHCR: no tengo permisos OIDC ni RAM para el stack completo.
- **Fase 6 (OTel/LGTM/SLO):** la dejé apagada por falta de RAM; `OTEL_ENABLED=false`.
- **P2.2 MetalLB/VIP, P3.4 alertas, P3.5 KEDA:** no hay VIP, collector ni KEDA en ultra-lite.
- **P7.1–P7.3, P7.5–P7.8:** Wazuh, kube-bench, cert-manager/TLS, autenticación en ingress y verificación de firmas no están desplegados.
- **P8.2 drenaje de nodo y quórum Galera 2/3, objetivo 99.9%:** con 1 nodo y 1 base de datos, no puedo provocarlos sin tumbar el clúster.
- **P8.1 cambio de DNS y P8.5 retirada de HAProxy/Keepalived:** requieren el entorno de producción.

## Lo que me queda pendiente

1. Hacer la **prueba de restauración** completa de P8.3 (parar api y worker, restaurar `catalog.sql`, levantar y verificar los 12 productos) y medir RTO/RPO reales.
2. Repetir el acta en `dev-lite`/`prod` cuando haya ≥8/16 GB y así poder marcar HA, quorum, Wazuh, TLS y SLO.
