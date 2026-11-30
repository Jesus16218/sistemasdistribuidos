# Perfil ultra-lite: todo el entorno en ~2 GB

Cuando Windows te deja poca memoria libre, el perfil `dev-lite` con VM libvirt ya no cabe. Este perfil mete **la migración completa en K3s directo dentro de WSL** (sin VM y sin Terraform) con un pod por servicio y límites de memoria ajustados. Flux sí cabe, pero en versión mínima: dos controladores y sin las piezas pesadas de la plataforma. No es un capricho: es lo que entraba en la memoria disponible.

| Requisito funcional | Cómo se cumple aquí |
|---------------------|---------------------|
| K3s / orquestación | K3s instalado por `scripts/k3s-ultra-lite.sh` en WSL con systemd |
| Deployments, Services, Ingress, HPA, PDB, probes | `deploy/ultra-lite/` (parches sobre `deploy/base/`) |
| Catálogo | MariaDB 1 pod, PVC 1 Gi en `local-path`, buffer InnoDB 32 MiB |
| Reviews | MongoDB 1 miembro de `rs0`, usuario `storeapp`, PVC 1 Gi, caché WiredTiger 256 MiB |
| Caché | Redis 1 pod (48 MiB) + 1 Sentinel con configuración escribible |
| Cola / worker / DLQ | RabbitMQ 1 pod, colas quorum y DLQs declaradas por el worker |
| Imágenes | Construidas en local e importadas al containerd de K3s (GHCR es privado) |
| GitOps (Fases 4 y 5) | En versión lite: workflows en GitHub y Flux con dos controladores, reconcilando `deploy/ultra-lite` desde `main`. Ver [gitops-lite.md](gitops-lite.md) |
| IaC / LGTM / Wazuh / HA | **N/A por RAM**; los manifiestos de la plataforma completa se eliminaron de este workspace y solo quedan como referencia el plan y la checklist |

## Presupuesto de memoria

`requests` es lo que el planificador reserva; `limits` es el techo de cada pod:

| Componente | Requests | Limits |
|------------|---------:|-------:|
| mariadb | 96 MiB | 256 MiB |
| mongodb | 192 MiB | 512 MiB |
| redis | 16 MiB | 64 MiB |
| redis-sentinel (+ init) | 16 MiB | 64 MiB |
| rabbitmq | 96 MiB | 256 MiB |
| web | 32 MiB | 64 MiB |
| api | 96 MiB | 192 MiB |
| worker | 96 MiB | 192 MiB |
| `mongo-init` / `store-seed` (Jobs) | 96 MiB | 320 MiB |
| **Total en regimen** | **~640 MiB** | **~1.4 GiB** |

K3s, Traefik, metrics-server y local-path suman otros ~350-450 MiB. Al terminar el despliegue, `free -m` marcó **~1.45 GiB usados / ~430 MiB libres** en un WSL de 2 GB, con ambos workers a 2 réplicas (HPA al 19% CPU). Los Jobs de arranque (`mongo-init`, `store-seed`) solo viven unos segundos.

> `mongosh` necesita ~150 MiB de RSS, por eso `mongo-init` y `store-seed` tienen un techo de 320 MiB. `mongod` con caché WiredTiger de 256 MiB necesita 512 MiB de límite. Si bajas esos valores, aparece `OOMKilled` (exit 137).

## 1. Configura WSL

En Windows, pon esto en `%USERPROFILE%\.wslconfig`:

```ini
[wsl2]
memory=2048MB
processors=2
swap=2048MB
localhostForwarding=true
```

En PowerShell ejecuta `wsl --shutdown` y vuelve a abrir Ubuntu para que el límite se aplique.

Si quieres activar systemd dentro de WSL (el script también lo intenta), hazlo así:

```sh
printf '\n[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf
```

Después ejecuta `wsl --shutdown` en PowerShell y abre Ubuntu otra vez.

## 2. Prepara las imágenes (solo una vez)

Sin iniciar sesión, las imágenes `ghcr.io/jesus16218/sistemasdistribuidos/*:dev` devuelven `denied`; por eso este perfil usa las locales `store-web:ultra-lite`, `store-api:ultra-lite` y `store-worker:ultra-lite`.

1. Arranca Docker Desktop solo mientras preparas las imágenes.
2. Desde WSL, sitúate en la raíz del workspace:

```sh
cd /mnt/c/Users/jesus/Documents/prueba2/kubernetes
make ultra-lite-images
```

Si ya hiciste `docker login ghcr.io`, el proceso intenta `docker pull` desde GHCR; si no puede, hace `docker build` desde `web/`, `application/` y `worker/`. Después importa las tres imágenes al containerd de K3s con `k3s ctr images import`.

3. **Detén Docker Desktop antes de `make ultra-lite`**. El script guarda las imágenes como `.tar` en `.ultra-lite-images/` y K3s las lee de ahí, así que Docker ya no hace falta cuando arranques. Además, el mount 9p que Docker Desktop crea en `/Docker/host` rompe kubelet en WSL2: el script lo desmonta solo, pero mejor tenerlo parado.

> Si quieres forzar una reconstrucción: `make ultra-lite-images-rebuild`.

## 3. Arranca el perfil

Desde WSL, en la raíz del workspace y **en una terminal interactiva** (sudo te pedirá la contraseña; no funciona si lo lanzas en segundo plano):

```sh
make ultra-lite
```

El script es idempotente: puedes repetirlo sin miedo y hace esto:

1. Revisa systemd y cuánta RAM hay libre.
2. Instala o arranca K3s (`--write-kubeconfig-mode 644`).
3. Importa las imágenes locales si aún no están.
4. Pone `local-path` como StorageClass por defecto.
5. Aplica `deploy/ultra-lite/data/data.yaml` (namespaces, secretos, datos).
6. Espera a MariaDB, MongoDB, Redis, Sentinel y RabbitMQ.
7. Inicializa el conjunto de réplicas `rs0` y el usuario `storeapp` (`mongo-init`).
8. Aplica `kubectl apply -k deploy/ultra-lite` (web/api/worker + ingress + HPA/PDB) y espera a que terminen los despliegues.
9. Siembra el catálogo y los reviews (`store-seed`, que usa `application/database/catalog.sql`) y muestra el estado.

## 4. Comprueba que todo está arriba

```sh
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml

kubectl get nodes -o wide
kubectl -n store get deploy,pods,svc,ingress,hpa,pdb -o wide
kubectl -n store-data get deploy,pods,pvc -o wide
kubectl -n store get cm store-config -o jsonpath='{.data.MONGO_HOSTS}{"\n"}{.data.OTEL_ENABLED}{"\n"}'

kubectl -n store port-forward svc/api 8080:8080 &
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
curl -fsS http://127.0.0.1:8080/products/cheapest

curl -fsS -X POST http://127.0.0.1:8080/products/ST-001/reviews \
  -H 'Content-Type: application/json' \
  -d '{"reviewer":"prueba","rating":5,"comment":"prueba 2gb"}'
sleep 3
curl -fsS http://127.0.0.1:8080/products/ST-001/reviews

mq=$(kubectl -n store-data get pods -o name | grep rabbitmq | head -1 | cut -d/ -f2)
kubectl -n store-data exec "$mq" -- rabbitmqctl list_queues name messages_ready
kubectl -n store logs deploy/worker --tail=30
```

Lo normal es ver 1 nodo `Ready`, 8 pods en `Running` (además de los Jobs ya terminados), `OTEL_ENABLED=false`, `/healthz` y `/readyz` respondiendo HTTP 200 y la review escrita por el worker a través de RabbitMQ.

### Lo que dio la comprobación final (29-30 nov 2026)

| Fase | Estado | Evidencia |
|------|--------|-----------|
| 0 — Validación estática | OK | `kubectl kustomize` de las 3 raíces (`deploy/base`, `deploy/ultra-lite`, `deploy/ultra-lite/data`) y `bash -n` de los scripts sin errores |
| 1 — Infraestructura | OK | Nodo `jhernandez` `Ready` (K3s v1.37.2+k3s1), StorageClass `local-path (default)` |
| 2 — Workloads | OK | web 1/1, api 1/1, worker 2/2; Ingress `store` con ADDRESS; HPA y PDB por deployment |
| 3 — Funcional | OK | `/healthz` y `/readyz` 200; `/products/cheapest` desde caché; review publicada, consumida por el worker y persistida en MongoDB; colas y DLQs a 0 mensajes |
| 4 — HA/VIP/quorum | **N/A** | Un solo nodo, sin MetalLB/keepalived (RAM insuficiente) |
| 5 — Seguridad | OK | `runAsNonRoot=true`, `readOnlyRootFilesystem=true`, `capabilities.drop=["ALL"]` en web/api/worker; 9 NetworkPolicies en `store` y 7 en `store-data` |
| 6 — Observabilidad | **N/A → desactivada** | `OTEL_ENABLED=false`, endpoint vacío; collector no desplegado; health checks y HPA siguen activos |
| 7 — Resiliencia | OK | Borrar el pod de web lo recrea y `rollout status` termina en segundos; DLQ vacía tras el fix de `redis.connect()` |
| 8 — GitOps/IaC/SLO | **PARCIAL** | GitHub Actions y Flux mínimo sí están activos y corrigen drift; Terraform/Longhorn/Wazuh/SLO siguen N/A y el plan completo queda como referencia para ≥16 GB |

Al terminar, `free -m` mostró `Mem: 1904 total, 1474 used, 430 available`, dentro de los 2 GB del WSL.

## 5. Si algo falla

| Síntoma | Causa y solución |
|---------|------------------|
| `ImagePullBackOff` en web/api/worker | Faltan las imágenes locales. Ejecuta `make ultra-lite-images` con Docker arrancado y luego `make ultra-lite`. El perfil usa `imagePullPolicy: Never`, nunca intenta GHCR. |
| `Failed to start ContainerManager: wrong number of fields (expected 6, got 7)` | Docker Desktop montó `/Docker/host` con un espacio sin escapar en `/proc/mounts`. Detén Docker Desktop y ejecuta `sudo umount /Docker/host && sudo systemctl restart k3s`. El script ya lo hace automáticamente. |
| `failed waiting on CRD 'helmcharts.helm.cattle.io': timed out` | Un arranque interrumpido dejó el CRD en `Established=False`. Solución: `kubectl delete crd helmcharts.helm.cattle.io && sudo systemctl restart k3s`. El script ya lo detecta y corrige. |
| Pods en `ContainerCreating` con `failed to load flannel 'subnet.env' file` | flannel tarda unos segundos en escribir `/run/flannel/subnet.env`. Espera; el script ya espera a que exista antes de aplicar los datos. Si no aparece, revisa `sudo journalctl -u k3s -n 50`. |
| `Error from server (NotFound): storageclasses.storage.k8s.io "local-path" not found` | El addon `local-storage` aún no creó la StorageClass. El script ya espera hasta 3 minutos. |
| `store-seed` falla con `ENOENT .../database/catalog.sql` | La imagen de API es antigua. Reconstruye con `make ultra-lite-images`. |
| `redis-sentinel` en `CrashLoopBackOff` | El config de ConfigMap es solo lectura; el manifest ya lo copia a un `emptyDir`. Si usas una versión anterior, aplica de nuevo `data.yaml`. |
| Pods `Pending` | RAM insuficiente. Cierra VS Code/Docker Desktop, revisa `free -m` en WSL y vuelve a aplicar `.wslconfig` con `wsl --shutdown`. |
| `OOMKilled` en api/worker | Baja `NODE_OPTIONS` ya está en 128 MiB; no lances pruebas de carga con HPA a 2 réplicas. Reduce `CACHE_TTL_SECONDS` si hace falta. |
| `mongo-init` no termina | Revisa `kubectl -n store-data logs job/mongo-init`. El Job se borra y se recrea en cada ejecución del script. Si sale `exit 137`, es OOM: no bajes el límite de 320 MiB. |
| MongoDB en `CrashLoopBackOff` con `security.keyFile is required` | El manifiesto ya genera el keyFile en un `initContainer` con caracteres base64 y permisos 0400. No uses guiones en la clave. |
| RabbitMQ en `CrashLoopBackOff` con `deprecated environment variables` | Se eliminó `RABBITMQ_VM_MEMORY_HIGH_WATERMARK`. El límite de memoria se controla con `+S 2:2 +A 10` en `RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS`. |
| `redis-sentinel` con `Can't resolve instance hostname` | Config `resolve-hostnames yes` + `announce-hostnames yes`. El initContainer copia la ConfigMap a un `emptyDir`; el script recrea el pod tras cambios de config. |
| `web` en `CrashLoopBackOff` con `host not found in upstream "otel-collector"` | Las imágenes antiguas usan `:-` y sustituyen el valor vacío por el hostname. El entrypoint usa `-` (respeta vacío) y elimina el location `/otlp/` cuando no hay collector. `web-config` usa `127.0.0.1:4318`. |
| Worker envía `catalog.refresh` a `catalog.dlq` con `Cannot read properties of undefined (reading 'isReady')` | `createSentinel()` de redis v5 **no conecta automáticamente**. Falta `await redis.connect()` en `start()` del worker. La imagen `store-worker:ultra-lite` ya está reconstruida con el fix. Purga la DLQ: `rabbitmqctl purge_queue catalog.dlq`. |
| `store-seed` con `ECONNREFUSED` a MariaDB | El Job necesita las mismas NetworkPolicies que api/worker. El manifest le pone la etiqueta `app.kubernetes.io/name: store-seed` y se añadió a `allow-data-egress` y `allow-store-ingress`. |
| `/readyz` devuelve 503 | Falta MariaDB, MongoDB o Sentinel. Revisa `kubectl -n store-data get pods` y los logs del API. |
| HPA sube a 2 réplicas | Está limitado a `maxReplicas: 2` con umbral del 85%. Con 2 GB, evita cargas sostenidas. |

## 6. Lo que este perfil no cubre

- Sin Terraform, Flux, Longhorn, MetalLB, cert-manager, Wazuh ni LGTM.
- `OTEL_ENABLED=false` y punto de envío OTLP vacío: el SDK de OpenTelemetry ni se carga (ahorro de ~40-60 MiB por proceso Node).
- HA/quorum, conmutación de VIP, drenaje de nodo y SLO 99.9%: **N/A**.
- Contraseñas de laboratorio en `deploy/ultra-lite/data/data.yaml`: cámbialas antes de exponer el puerto 80 o 8080.
- Para volver al plan completo (3 nodos, Terraform, Flux, Wazuh) necesitarías una máquina con ≥16 GB y generar de nuevo esa implementación. Aquí solo quedan `PLATFORM-MIGRATION-PLAN.md`, `MIGRATION-ES.md` y la checklist como explicación de por qué no se pudo ejecutar en este workspace.
- Las 14 pruebas ejecutadas y sus resultados reales están en [acta-pruebas-ultra-lite.md](acta-pruebas-ultra-lite.md).
