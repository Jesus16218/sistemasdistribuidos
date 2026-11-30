# Perfil dev-lite: 1 VM, 8 GB RAM

Este perfil es para **desarrollo y pruebas** en una máquina de 8 GB. No está pensado para alta disponibilidad: el cluster HA de 3 nodos sigue siendo `envs/prod` y el plan original (`PLATFORM-MIGRATION-PLAN.md`).

La Fase 6 (OpenTelemetry + LGTM) la saltamos **por decisión del profesor** en este perfil. Las pruebas de HA/quórum aparecen como **N/A** porque con un solo nodo no hay failover ni mayoría.

> Si Windows te deja solo ~2 GB libres (no 8 GB), este perfil tampoco cabe.
> Usa [ultra-lite-2gb.md](../02-ultra-lite/ultra-lite-2gb.md): K3s directo en WSL, sin VM
> libvirt y con la capa de datos reducida a un pod por servicio.

> Ten en cuenta que todo lo que sigue es el plan para una máquina de 8 GB. En tu
> perfil ultra-lite de 2 GB no se ejecutó: aquí queda para cuando tengas más RAM.

## 1. Qué cambió

| Archivo | Cambio |
|---------|--------|
| `infra/terraform/envs/dev/terraform.tfvars` | `node_count = 1`, `memory_gb = 5`, `vcpus = 2`, `disk_gb = 20`; Longhorn con 1 réplica y UI apagada |
| `%USERPROFILE%/.wslconfig` | `memory=1GB`, `processors=2`, `swap=512MB`, `nestedVirtualization=true` (WSL no compete con la VM ni con Docker) |
| `infra/terraform/envs/dev/variables.tf` | los mismos valores por defecto para que `terraform validate` no contradiga el tfvars |
| `infra/terraform/modules/k3s-nodes/` | comentarios y outputs ajustados: `node_count = 1` ya era válido (`>= 1`) y usa `--cluster-init` |
| `clusters/dev/flux.yaml` | parches **solo de dev**: MariaDB/MaxScale/MongoDB/RabbitMQ a 1 instancia, ConfigMap de la app apuntando a `mongodb-0` y con `OTEL_ENABLED=false`, Wazuh con PVC/JVM reducidos; `observability-configs` suspendido y `security-configs` depende directamente de `apps` |
| `deploy/overlays/dev/replicas.yaml` | web/api/worker = 1 réplica cada uno |
| `deploy/overlays/dev/hpa.yaml` | `minReplicas: 1`, `maxReplicas: 2` (techo para no agotar el nodo) |
| `deploy/overlays/dev/pdb.yaml` | `maxUnavailable: 1` en vez de `minAvailable: 1` (con 1 réplica, `minAvailable` bloquea cualquier eviction) |

`deploy/base/`, `clusters/prod/` e `infra/terraform/envs/prod/` **no se
tocaron**: el perfil HA sigue igual. Los cambios de datos se hacen con
`spec.patches` del Kustomization de Flux, no editando los manifiestos
compartidos, para que prod no herede el dimensionamiento de dev.

## 2. Cuánta memoria necesitas (requests, aproximado)

| Capa | Antes (3 nodos / dev) | Ahora (1 nodo / dev-lite) |
|------|----------------------|---------------------------|
| web + api + worker (2/2/1) | 512 MiB | 320 MiB (1/1/1) |
| MariaDB + MaxScale + MongoDB + Redis + RabbitMQ | 2.9 GiB | 1.25 GiB |
| Wazuh (manager/indexer/dashboard/agente/bridge) | 1.03 GiB | ~0.8 GiB |
| LGTM + OTel | 1.5 GiB | 0 (Fase 6 suspendida) |
| Operadores + Flux + K3s/etcd/Traefik/Longhorn | ~1.5 GiB | ~1.5 GiB |
| **Total** | **~7.4 GiB** (inviable en 6 GB) | **~3.9 GiB** (la VM tiene 5 GB: ~1 GB de margen) |

El host de 8 GB se reparte así: **VM 5 GB + WSL 1 GB + Windows/Docker ~2 GB**.
Bajar la VM a 4 GB deja los requests sin margen y aparecen pods `Pending`;
solo es posible si suspendes `wazuh-configs` y aceptas Fase 7 como parcial.

Los límites (`limits`) siguen siendo más altos que los requests; no actives
stressors de CPU/memoria por encima de lo indicado en `chaos-kubernetes.md`.

## 3. Cómo arrancarlo

Desde WSL/Linux con KVM/libvirt y Docker daemon activo, en la raíz de
`kubernetes/`:

```sh
bash infra/terraform/setup-libvirt.sh
source infra/terraform/use-local-backend.sh
make bootstrap                 # solo la primera vez

make plan ENV=dev              # revisa el plan antes de aplicar
make apply ENV=dev             # interactivo: SI YA HAY 3 VMs, terraform
                               # borrará server-1 y server-2 y sus volúmenes
make fetch-kubeconfig ENV=dev
make plan-platform ENV=dev     # Longhorn + Flux
make apply-platform ENV=dev

kubectl --kubeconfig=infra/terraform/envs/dev/kubeconfig-dev get nodes -o wide
flux get kustomizations -A
```

Después de cambiar `%USERPROFILE%/.wslconfig`, ejecuta en PowerShell
`wsl --shutdown` y vuelve a abrir Ubuntu; si no, el límite de 1 GB no se aplica.
Para liberar memoria cuando no uses Terraform: `docker stop minio-state
dynamodb-local`.

Cuando arranques, espera ver **1** nodo `Ready`, `observability-configs`
suspendida, el resto de Kustomizations `Ready=True` y pods sin `Pending`/`CrashLoopBackOff`.

> Antes de `make apply`, revisa que no necesitas datos que vivieran solo en
> las VM `server-1`/`server-2`. Con Longhorn a 1 réplica no hay copia en otro
> nodo; haz un backup antes si ya hay datos reales.

## 4. Pruebas del plan en este perfil

### Sí se pueden ejecutar

- Funcional y smoke (P0.1, P2.1, P3.2, P3.3, P5.4): catálogo, escrituras de
  reviews vía RabbitMQ, DLQ, caché y `/healthz` / `/readyz`.
- Carga/estrés moderado (`ab`, k6, Siege) con 1 réplica por capa: primero
  smoke, luego load, y stress con rampas cortas.
- Chaos de pod (`pod-kill`, `container-kill`) en `store`: el Deployment se
  recrea; **espera downtime corto**, no 99.9% de disponibilidad.
- Partición/retardo de red `store` ↔ `store-data`, y presión de recursos con
  los stressors limitados.
- `FLUSHALL` + carga para medir el efecto de caché.
- Backup/restore con una sola instancia de MariaDB/MongoDB/RabbitMQ: ver
  `backup-restore.md` (versión 1 réplica).
- KEDA y `queue-monitoring` siguen suspendidos; no son necesarios para estas
  pruebas.

### No aplicables en dev-lite (marcar N/A)

| Prueba | Motivo |
|--------|--------|
| Node drain / pérdida de nodo / failover de VIP (P8.2, `runbooks/node-loss.md`) | Solo hay 1 nodo: drenarlo es una caída total, no un failover |
| Quorum etcd 2/3 y Galera `kill 2 of 3` | No hay mayoría ni 3 pods que matar |
| Round-robin `X-Web-Node` entre web1-3 / dos réplicas de LB | Hay 1 réplica web y no hay HAProxy/Keepalived en la ruta K8s |
| HAProxy/Keepalived VIP, `DB_HOST=galera1` SPoF | Escenarios del Compose original, no del cluster K3s |
| Fase 6 completa (P6.1–P6.6) | Saltada por decisión del profesor; sin dashboards LGTM, alertas Prometheus, burn-rate ni collector |
| P7.3 hacia Grafana | No hay Grafana; la ruta a Slack del alert-bridge sigue disponible |
| SLO de disponibilidad 99.9% durante pod-kill | Con 1 réplica no hay redundancia; mide el tiempo de recuperación, no la disponibilidad HA |

Si necesitas correr esas pruebas, usa `envs/prod` (3 nodos), restaura los
archivos de `clusters/prod` y `deploy/overlays/prod`, y activa la Fase 6 en un
host con más RAM. **No cambies dev a 3 nodos y dejes los parches aplicados**:
los pods de datos quedarían al 50% y las conclusiones serían inválidas.

## 5. Si algo falla

- Los parches usan `spec.patches` de `Kustomization` (Flux >= 0.41; el
  bootstrap de Terraform instala una versión reciente). Si tu Flux es antiguo,
  actualízalo antes de aplicar.
- Si el pod de MariaDB no arranca con Galera de 1 nodo, añade otro patch en el
  stage `data` de `clusters/dev/flux.yaml`:
  `- op: replace / path: /spec/galera/enabled / value: false` y reinicia el
  recurso `MariaDB`. `MaxScale` debe seguir apuntando al mismo Service.
- Si una Kustomization aparece `Stalled`, revisa `flux get kustomizations -A`:
  las suspendidas a propósito en dev son `observability-configs`,
  `keda-operator`, `keda-autoscaling` y `queue-monitoring`.
- Para volver al perfil HA no basta con cambiar `node_count`: hay que quitar
  los parches de `clusters/dev/flux.yaml`, restaurar `deploy/overlays/dev` y
  usar `envs/prod`.

## 6. Comandos que te servirán

```sh
# Estado del perfil
kubectl get nodes -o wide
kubectl -n store get deploy,pods -o wide
kubectl -n store-data get pods,pvc -o wide
kubectl -n security get pods -o wide
flux get kustomizations -A | grep -E 'observability|wazuh|apps|data|queues'

# Prueba funcional rápida
curl -fsS http://<metalbl-ip>/healthz
kubectl -n store port-forward svc/api 8080:8080 &
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz

# Galera de una sola instancia
kubectl -n store-data exec <galera-pod> -- mariadb -e "SAOW STATUS LIKE 'wsrep_cluster_size';"
# esperado: 1

# Suites unitarias (no hay casos *.test.js todavía; el comando existe)
(cd application && npm ci && npm test)
(cd worker && npm ci && npm test)
```
