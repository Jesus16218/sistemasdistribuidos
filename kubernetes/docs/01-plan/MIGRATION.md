# Guía de migración de la plataforma: de Compose a K3s

**Estado de la guía: se escribió cuando aún no había nada desplegado.** Esta guía se escribió tomando como base
[PLATFORM-MIGRATION-PLAN.md](../../../distributedsystems-main/PLATFORM-MIGRATION-PLAN.md),
que se queda en el repositorio de Compose. Aquí **no** se ejecutó
Terraform, `kubectl`, Flux, Docker, `make` ni ninguna suite de
pruebas. Cuando veas algo como "Ya está en ...", significa que ese archivo existe en la ruta indicada; **no** quiere decir que el componente esté desplegado, probado o funcionando. La validación te toca a ti después de la migración.

Docker Compose sigue siendo el entorno de **desarrollo local**. El stack de K3s es
el runtime al que apuntamos. Si quieres ir marcando casilla por casilla, usa
[MIGRATION-CHECKLIST.md](./MIGRATION-CHECKLIST.md).

> **Actualización real:** esta guía se escribió antes de desplegar nada. Después
> sí se desplegó y se probó el perfil ultra-lite de 2 GB: 14 pruebas reales,
> GitHub Actions y Flux activos. Donde aquí dice «no se ejecutó», léelo como
> «no se ejecutó la plataforma completa de 3 nodos». La evidencia está en el
> [acta de pruebas](../02-ultra-lite/acta-pruebas-ultra-lite.md) y en
> [gitops-lite.md](../02-ultra-lite/gitops-lite.md).
>
> **Cumplimiento del plan:** de los 49 puntos `P0.1`–`P8.5`, **6 están completos**,
> **14 parciales** y **29 no aplican con 2 GB**. Contando el parcial como media
> casilla: **~27 % del plan completo**, o **~65 % de lo que sí era aplicable** en
> este perfil. El desglose está al final de este archivo.

---

## Desglose del cumplimiento

| Bloque | Completos | Parciales | N/A | Comentario |
|--------|-----------|-----------|-----|------------|
| P0 — imágenes y prerrequisitos | 2 | 1 | 0 | Imágenes, config 12-factor y GHCR; las etiquetas semver no están completas |
| P1 — Terraform | 0 | 0 | 5 | Sin VMs ni backend remoto |
| P2 — cargas y datos | 1 | 4 | 0 | Kustomize, Ingress, HPA/PDB y NetworkPolicies sí; sin operadores ni MetalLB |
| P3 — colas | 2 | 1 | 2 | RabbitMQ, publisher y worker funcionan; sin KEDA ni alertas |
| P4 — CI/CD | 0 | 2 | 3 | CI y release corren en GitHub; sin OIDC, cosign ni protección de ramas |
| P5 — Flux/GitOps | 0 | 2 | 5 | Flux mínimo y drift corregido; sin SOPS, promoción ni notificaciones |
| P6 — observabilidad | 0 | 0 | 6 | Saltada por decisión del profesor y falta de RAM |
| P7 — seguridad | 0 | 3 | 5 | securityContext, RBAC y usuarios de BD; sin Wazuh, TLS ni kube-bench |
| P8 — corte y resiliencia | 1 | 3 | 1 | Pod-kill, vuelcos y runbooks; sin cutover real ni restore drill |
| **Total** | **6** | **14** | **29** | **~27 % del plan / ~65 % de lo aplicable** |

La cuenta excluye a propósito los puntos que requieren 3 nodos, VMs, DNS real,
OIDC, LGTM o Wazuh: marcarlos como «hechos» sería mentir. Si algún día tienes
≥16 GB, el hueco que queda es exactamente ese: P1, P6, la parte HA de P2/P3/P5
y el corte P8.

> **Perfil de pruebas en 8 GB:** `envs/dev` ahora levanta **1 VM** (6 GiB) en vez de
> 3, con 1 réplica por componente de app/datos, parches de Flux solo para dev, la Fase 6
> (LGTM/OTel) suspendida por decisión del profesor, y las pruebas de HA/quorum marcadas
> como N/A. Échale un ojo a [docs/dev-lite-profile.md](../03-referencia/dev-lite-profile.md) antes
> de ejecutar las pruebas. `envs/prod` mantiene el objetivo HA de 3 nodos.
>
> **Nota sobre este workspace:** las rutas de la plataforma completa (`infra/`,
> `clusters/`, `deploy/platform/`, `deploy/overlays/`, `.github/`) se quitaron después de
> verificar el perfil de 2 GB. Aquí aparecen como descripción del plan
> original, no como archivos que puedas ejecutar. Lo que sí está desplegado está documentado en
> [docs/acta-pruebas-ultra-lite.md](../02-ultra-lite/acta-pruebas-ultra-lite.md).

---

## 1. Resumen ejecutivo de la arquitectura objetivo

| Tema | Compose (hoy, dev local) | Objetivo en K3s |
|---------|---------------------------|------------|
| Runtime | Un solo host, `docker compose`, servicios estáticos `web1-3`/`app1-3` | K3s de 3 nodos con etcd embebido; Deployments + Services, overlays de Kustomize |
| Ingress | HAProxy `presentation-entry` + VIPs de Keepalived | Ingress Traefik de K3s + TLS de cert-manager + VIP de MetalLB en bare metal; sin HAProxy/Keepalived en la ruta de producción |
| Apps | `nginx:alpine` + `application/index.js` | Deployments `web`, `api`, `worker` desde `ghcr.io/jesus16218/sistemasdistribuidos/{web,api,worker}` |
| Datos | `mariadb-galera`, replica set de MongoDB, Redis Sentinel | Operadores en `store-data`: MariaDB Galera (+ proxy consciente de la base de datos), replica set de MongoDB, Redis Sentinel/HA |
| Async | Ninguno | RabbitMQ Cluster Operator (3 réplicas, colas quorum, DLQ) en `store-data`; `worker/` consume; la API publica |
| Observabilidad | Contenedor Nagios, encabezados personalizados en `catalog.js` | OTel Collector (agente + gateway) → Loki/Tempo/Mimir/Grafana en `observability`; Nagios se mantiene **externo** |
| Seguridad | Contraseñas en archivo env, red compartida | SOPS/External Secrets, PSA `restricted` en `store` (namespaces de plataforma baseline/privileged con auditoría restricted), NetworkPolicies, Kyverno, Trivy/cosign, Wazuh en `security` |
| Entrega | `docker compose up --build` manual | Terraform (nodos/K3s/Flux) → GitOps con FluxCD → build/firma/promoción con GitHub Actions |

Flujo: GitHub Actions construye/firma/sube imágenes y actualiza las etiquetas en Git →
FluxCD reconcilia `clusters/{dev,prod}` → las cargas de trabajo, operadores de plataforma y
políticas llegan a K3s en un orden `dependsOn`. OTLP se envía a
`http://otel-collector.observability.svc.cluster.local:4317`.

### Namespaces y hosts

| Namespace | Para qué se usa |
|-----------|---------|
| `store` | Deployments de web, api, worker y sus Services/Ingress |
| `store-data` | MariaDB Galera, replica set de MongoDB, Redis, RabbitMQ |
| `observability` | OTel Collector, Loki, Tempo, Mimir, Grafana, reglas de alertas |
| `security` | Manager/indexer/dashboard de Wazuh, External Secrets, políticas de Kyverno |
| `cert-manager`, `metallb-system`, `flux-system` | Piezas de soporte de la plataforma |

| Entorno | Host de ingress | Punto de entrada de Flux | Entorno de Terraform |
|-------------|--------------|-----------------|---------------|
| dev | `store.dev.example.com` | `clusters/dev/` | `infra/terraform/envs/dev/` |
| prod | `store.example.com` | `clusters/prod/` | `infra/terraform/envs/prod/` |

Los nombres de host, las IPs de MetalLB, las IPs de los nodos del clúster y todas las contraseñas son valores de ejemplo
y **tienes que reemplazarlos antes de cualquier despliegue compartido** (mira
[docs/secrets-and-access.md](../03-referencia/secrets-and-access.md)).

---

## 2. Prerrequisitos externos que no puedes aprovisionar desde esta máquina

Ninguno de estos puntos se puede crear solo con este repositorio, y ninguno se
creó ni se comprobó al escribir esta guía. Los tienes que conseguir por tu cuenta:

| Requisito | Por qué es externo | Dónde se usa |
|-------------|--------------------|----------------------|
| 1 VM libvirt/KVM para dev-lite (~2 vCPU / 6 GB) o 3 VM para HA/prod, con acceso SSH | Terraform necesita un hipervisor/cuenta en la nube y credenciales | `infra/terraform/modules/k3s-nodes`, `infra/terraform/envs/{dev,prod}` |
| Bucket S3 + tabla DynamoDB para el estado de Terraform, con bloqueo (locking) | Necesitas una cuenta en la nube y credenciales IAM | `infra/terraform/bootstrap/` |
| Registros DNS para `store.dev.example.com` y `store.example.com`, más registros ponderados para el cutover | Necesitas acceso al proveedor de DNS | Ingress, `clusters/{dev,prod}`, [docs/runbooks/deploy.md](../03-referencia/runbooks/deploy.md) |
| Un rango de IPs libres para MetalLB | Necesitas control del router/red | `deploy/platform/` (configuración de MetalLB) |
| Permisos del repositorio/paquete GHCR y confianza OIDC de GitHub | Necesitas configurar la organización/repo en GitHub | `.github/workflows/{ci,release,terraform}.yml`, `docs/secrets-and-access.md` |
| Protección de rama en GitHub + entorno protegido con aprobación manual | Es configuración de GitHub, no un archivo | `.github/workflows/terraform.yml`, puerta de promoción de `clusters/prod` |
| Par de claves age, configuración de SOPS y credenciales de algún almacén de secretos externo | Las claves se generan offline; nunca las subas al repo | `docs/secrets-and-access.md`, `deploy/platform/security` |
| Webhook de Slack (notificaciones de Flux + Wazuh/Grafana) | Es un secreto que debe vivir fuera de Git | `clusters/{dev,prod}`, `deploy/platform/{observability,wazuh}` |
| Credenciales/correo del emisor ACME para cert-manager | Necesitas una cuenta de CA externa | `deploy/platform/security-core` |
| Contraseñas reales de base de datos/MongoDB/Redis/RabbitMQ/Wazuh/Nagios | Las tienes que generar tú | Secretos cifrados, `docs/secrets-and-access.md` |
| Un lugar para guardar backups (bucket compatible con S3) y una ventana para probar restauraciones | Necesitas almacenamiento externo y tiempo para hacerlo | [docs/backup-restore.md](../03-referencia/backup-restore.md) |
| Decidir si vas a instalar Chaos Mesh/Litmus y tener un generador de carga (por ejemplo k6) | Lo ejecutas tú después de la migración | [docs/chaos-kubernetes.md](../03-referencia/chaos-kubernetes.md) |

Alternativa local para una prueba rápida de un solo desarrollador:
`minikube start --nodes 1` para dev-lite (`--nodes 3` solo si quieres ensayar HA;
es manual y no es el runtime objetivo). Nada de esta documentación se ejecutó
contra Minikube o K3s.

---

## 3. Restricciones de 8 GB de RAM (perfil dev-lite)

El stack HA completo **no** cabe en un host de 8 GB. El perfil ejecutable está
documentado en [docs/dev-lite-profile.md](../03-referencia/dev-lite-profile.md):

1. **Nodos:** **1** VM de K3s (`node_count = 1`, `memory_gb = 6`, `vcpus = 2`,
   `disk_gb = 20`) en `infra/terraform/envs/dev/terraform.tfvars`. El perfil HA
   anterior de 3 nodos sigue en `envs/prod`. Añade swap al host y cierra Compose u otras
   apps pesadas mientras haces las pruebas.
2. **Almacenamiento:** Longhorn con `numberOfReplicas = 1`, UI desactivada y
   PVCs pequeños. No hay redundancia: si pierdes el disco, tendrás que restaurar desde
   [docs/backup-restore.md](../03-referencia/backup-restore.md).
3. **Aplicaciones:** web/api/worker con 1 réplica (`deploy/overlays/dev`), HPA
   1-2, PDB con `maxUnavailable: 1` para que esa única réplica se pueda desalojar.
4. **Capa de datos:** los `spec.patches` de Flux en `clusters/dev/flux.yaml` reducen
   MariaDB, MaxScale, MongoDB y RabbitMQ a una instancia cada uno y apuntan la
   API a `mongodb-0`. Prod mantiene 3/3/3 y los manifiestos compartidos no cambian.
5. **Fase 6 saltada:** `observability-configs` está suspendida en dev (decisión
   del profesor). No hay LGTM, collector, dashboards ni alertas de Prometheus;
   `OTEL_ENABLED` está en `false` para api/worker. `security-configs` ahora espera
   directamente a `apps` para que no se quede en `Stalled`.
6. **Wazuh:** sigue activo (1 manager/indexer/dashboard) con PVCs más pequeños y
   menos memoria para el indexer mediante parches de Flux. El envío de alertas a Grafana (P7.3) es N/A en
   dev; la ruta del webhook de Slack sí sigue disponible.
7. **Orden:** plataforma → datos → cola → apps → seguridad/Wazuh, revisando
   `kubectl get pods -A` entre pasos.
8. **Compose vs K3s:** levanta Compose solo cuando lo necesites y apágalo antes de levantar
   el stack dev de K3s en la misma máquina. Durante el cutover, los dos entornos viven en
   hosts/IPs *distintos*, y los pesos de DNS deciden a dónde va el tráfico.

Estos valores son propuestas, no resultados medidos de capacidad.

---

## 4. Orden paso a paso (sigue el "Orden sugerido" del plan)

Todos los comandos de abajo son para que los ejecutes tú desde una máquina de operador
bien configurada. No son pruebas y no se ejecutaron al escribir esta guía.
Los targets de `make` están definidos en [Makefile](../../Makefile); cada uno indica sus
propios prerrequisitos.

**Paso 1 — Fase 0 + 1: imágenes y clúster.**
Prerrequisitos: Docker/Podman, libvirt o credenciales cloud, backend S3/DynamoDB.

```sh
make build                    # imágenes locales desde application/, web/, worker/
make bootstrap                # prerrequisitos del estado remoto de Terraform (credenciales manuales)
make plan ENV=dev             # etapa 1: red + 1 VM K3s (dev-lite)
make apply ENV=dev            # aprobación interactiva; si ya existen 3 VMs,
                              # esto elimina server-1 y server-2 (y sus discos)
make fetch-kubeconfig ENV=dev # copia el kubeconfig desde el primer nodo
kubectl --kubeconfig=infra/terraform/envs/dev/kubeconfig-dev get nodes -o wide
make plan-platform ENV=dev    # etapa 2: Longhorn + Flux
make apply-platform ENV=dev   # etapa 2: aprobación interactiva
```

**Paso 2 — Fase 5: Flux primero.**
Terraform hace bootstrap de Flux; `clusters/{dev,prod}` se encarga de todo lo demás.

```sh
flux get kustomizations -A    # deberías ver Kustomizations en clusters/dev (o clusters/prod)
flux get sources git -A
```

**Paso 3 — Fase 2: apps sin estado, luego operadores de datos.**
`deploy/base` tiene los manifiestos comunes; `deploy/overlays/{dev,prod}` ajustan
réplicas y recursos; `deploy/platform/operators` instala los operadores de datos.
No pases a prod hasta que dev esté estable.

```sh
kubectl -n store get deploy,pods,svc,ing -o wide
kubectl -n store-data get pods -o wide
kubectl get networkpolicies -A
```

**Paso 4 — Fase 4: CI/CD en paralelo con la Fase 2.**
Revisa `.github/workflows/{ci,release,terraform}.yml`. La protección de ramas y
la confianza OIDC son **configuraciones manuales en GitHub**; los workflows por sí solos no pueden
crearlas. La CI ejecuta tus suites de pruebas — aquí no se ejecutó nada.

**Paso 5 — Fase 6: OTel + LGTM antes de las colas.**
`deploy/platform/observability` despliega el collector y LGTM. Comprueba que el OTLP
desde la API/web/navegador llega a `otel-collector.observability.svc.cluster.local:4317`.

**Paso 6 — Fase 3: RabbitMQ + worker.**
`deploy/platform/rabbitmq` y `worker/`. Las colas quorum y las DLQ deben existir
antes de activar el publisher en `application/index.js` para tráfico real.

**Paso 7 — Fase 7: Wazuh y endurecimiento, luego el cutover de la Fase 8.**
`deploy/platform/wazuh`, `deploy/platform/security`, `deploy/platform/security-core`.
Empieza por [docs/secrets-and-access.md](../03-referencia/secrets-and-access.md).

Para el cambio real de tráfico, mira [docs/runbooks/deploy.md](../03-referencia/runbooks/deploy.md);
para detenerlo o deshacerlo, mira [docs/runbooks/rollback.md](../03-referencia/runbooks/rollback.md).

---

## 5. Mapeo de casillas de verificación de las fases 0-8

Clave: `Ya está en <ruta>` = ese archivo existe en la ruta indicada; sin verificar.
`tú debes <acción>` = te toca hacerlo fuera de este repo o en una ventana de
validación posterior. Los mismos IDs se usan en
[MIGRATION-CHECKLIST.md](./MIGRATION-CHECKLIST.md).

| ID | Casilla del plan (resumen) | Implementación / paso manual |
|----|-----------------------|------------------------------|
| P0.1 | Imágenes versionadas, mínimas, non-root; `/healthz` y `/readyz` | Ya está en `application/Dockerfile`, `application/index.js`, `web/Dockerfile` |
| P0.2 | Configuración de API 12-factor | Ya está en `application/index.js` + `deploy/base/` (ConfigMaps/Deployments) |
| P0.3 | Registro GHCR y etiquetas `sha-<commit>` + semver | Ya está en `.github/workflows/release.yml` y las etiquetas de imagen de `deploy/base/` |
| P1.1 | Módulos de Terraform network/k3s-nodes/flux-bootstrap/storage | Ya está en `infra/terraform/modules/{network,k3s-nodes,flux-bootstrap,storage}` |
| P1.2 | 3 nodos con K3s y etcd embebido en alta disponibilidad | Ya está en `infra/terraform/modules/k3s-nodes` + `infra/terraform/envs/{dev,prod}`; **dev-lite usa 1 VM (sin HA)**, prod conserva 3; tú debes: proporcionar VMs/credenciales del hipervisor y ejecutar `make apply` |
| P1.3 | Estado remoto con bloqueo; separación dev/prod | Ya está en `infra/terraform/bootstrap/` + `infra/terraform/envs/{dev,prod}`; tú debes: crear el bucket S3 y la tabla DynamoDB y proporcionar credenciales de AWS |
| P1.4 | Bootstrap de FluxCD mediante el proveedor flux de Terraform | Ya está en `infra/terraform/modules/flux-bootstrap` + `clusters/{dev,prod}` |
| P1.5 | `fmt`, `validate`, `tflint`, `checkov` en CI | Ya está en `.github/workflows/ci.yml`, `.github/workflows/terraform.yml` (instalación de herramientas en CI) |
| P2.1 | Base de Kustomize + overlays de dev/prod: web, api, worker, ConfigMaps, Services, Ingress | Ya está en `deploy/base/`, `deploy/overlays/dev/`, `deploy/overlays/prod/` |
| P2.2 | Ingress/Traefik + MetalLB en lugar de HAProxy/Keepalived | Ya está en `deploy/base/` y `deploy/platform/`; tú debes: asignar un rango de IP de MetalLB y nombres DNS reales |
| P2.3 | Requests/limits, probes, HPA, PDB, distribución por topología (topology spread) | Ya está en `deploy/base/` (probes, recursos, HPA, PDB) y `deploy/overlays/{dev,prod}/` (dimensionamiento de dev) |
| P2.4 | Operadores de la capa de datos (MariaDB Galera + proxy, MongoDB RS, Redis Sentinel, operador de RabbitMQ) | Ya está en `deploy/platform/operators/` y `deploy/platform/rabbitmq/` |
| P2.5 | NetworkPolicies de denegación por defecto con permisos explícitos por capa | Ya está en `deploy/base/networkpolicies.yaml` |
| P3.1 | RabbitMQ con 3 réplicas, colas quorum, volúmenes persistentes | Ya está en `deploy/platform/rabbitmq/cluster.yaml`/`definitions.yaml`; el parche de Flux en dev pone `replicas: 1` y PVC de `1Gi` (las colas quorum siguen funcionando, sin redundancia); 3 sigue siendo el objetivo HA |
| P3.2 | Consumidor en `worker/` + publisher en la API | Ya está en `worker/` y `application/index.js` |
| P3.3 | Exchanges, colas, DLQs, esquemas de mensajes en Git | Ya está en `deploy/platform/rabbitmq/` (definiciones/topología) y `worker/` |
| P3.4 | Alertas de profundidad de cola, retraso de consumidores, DLQ | Ya está en `deploy/platform/observability/` (reglas de alertas) y `docs/slo.md` |
| P3.5 | Autoescalado de workers según la profundidad de cola (KEDA, opcional) | Ya está en `deploy/platform/operators/keda/` y `deploy/platform/autoscaling/`; las etapas de Flux están suspendidas por defecto. tú debes: reanudarlas después del cutover y eliminar el HPA del worker |
| P4.1 | CI de PR: lint/tests/build/Trivy/Terraform validate/kubeconform | Ya está en `.github/workflows/ci.yml` (las pruebas las ejecutas tú más adelante) |
| P4.2 | Release de `main`: push a GHCR, cosign, SBOM, actualización de etiqueta GitOps | Ya está en `.github/workflows/release.yml` |
| P4.3 | OIDC hacia la nube/registro, sin secretos de larga duración | Ya está en `.github/workflows/{ci,release,terraform}.yml` + `docs/secrets-and-access.md`; tú debes: configurar la confianza OIDC de GitHub |
| P4.4 | Comentario de plan en PR; apply en main protegido con aprobación | Ya está en `.github/workflows/terraform.yml`; tú debes: configurar protección de ramas en GitHub + aprobación de entorno |
| P4.5 | Alternativa de Jenkins | Queda fuera de alcance por decisión; no hay archivos de Jenkins |
| P5.1 | Objetos de bootstrap de Flux en `clusters/<env>`; Terraform solo arranca Flux | Ya está en `clusters/{dev,prod}/` e `infra/terraform/modules/flux-bootstrap` |
| P5.2 | dev sigue `main`, prod sigue etiquetas/rama de release con aprobación de PR | Ya está en `clusters/{dev,prod}/` + `.github/workflows/release.yml`; tú debes: hacer cumplir la protección de ramas/política de etiquetas en GitHub |
| P5.3 | ImageRepository/ImagePolicy/ImageUpdateAutomation | Ya está en `clusters/{dev,prod}/`; tú debes: darle a Flux un token de lectura de GHCR si los paquetes son privados |
| P5.4 | Cadena `dependsOn` operadores → datos → cola → apps → configuraciones de observabilidad | Ya está en las Kustomizations de `clusters/{dev,prod}/` que referencian `deploy/platform/` y `deploy/base/` |
| P5.5 | Corrección de drift y rollback con `git revert` | Ya está en `docs/runbooks/deploy.md`, `docs/runbooks/rollback.md`; tú debes: mantener la disciplina del equipo (nada de `kubectl edit` directo) |
| P5.6 | SOPS (age) o External Secrets con desencriptado de Flux | Ya está en `docs/secrets-and-access.md`, `deploy/platform/security-core/` y los ExternalSecrets en `deploy/base/` / `deploy/platform/operators/data/`; tú debes: generar la clave age y proporcionar credenciales del almacén de secretos |
| P5.7 | Flux Provider/Alert hacia Slack/estado de GitHub | Ya está en `clusters/{dev,prod}/`; tú debes: crear el secreto del webhook de Slack |
| P6.1 | Stack LGTM vía Helm gestionado por Flux; gateway Alloy/OTel | Ya está en `deploy/platform/observability/`; **saltado en dev-lite** (`observability-configs` suspendida por decisión del profesor); tú debes: activarlo solo si tienes más RAM |
| P6.2 | Instrumentación OTel: API Node, módulo Nginx, navegador | Ya está en `application/index.js`, `web/nginx.conf`, `web/Dockerfile`, `web/catalog.js` |
| P6.3 | DaemonSet del collector + gateway, entrada OTLP, salida Loki/Tempo/Mimir, `k8sattributes` | Ya está en `deploy/platform/observability/` |
| P6.4 | Dashboards: RED, tasa de aciertos de caché, Galera, RabbitMQ, saturación; alertas | Ya está en `deploy/platform/observability/` |
| P6.5 | SLOs y alertas de burn-rate | Ya está en `docs/slo.md` + reglas de alertas en `deploy/platform/observability/` |
| P6.6 | Nagios como monitor externo de caja negra | tú debes: desplegar Nagios fuera de K3s y llevar las comprobaciones de `nagios/architecture.cfg` a los hosts de ingress, expiración de TLS y accesibilidad de la API de K8s |
| P7.1 | Manager/indexer/dashboard de Wazuh + DaemonSet de agentes en `security` | Ya está en `deploy/platform/wazuh/` |
| P7.2 | FIM, detección de vulnerabilidades, rootcheck, ingesta de logs de auditoría de K8s | Ya está en `deploy/platform/wazuh/`; tú debes: habilitar el registro de auditoría de la API de K3s en los nodos y confirmar que los logs llegan |
| P7.3 | Alertas de Wazuh hacia Grafana/Slack; respuesta activa conservadora | Ya está en `deploy/platform/wazuh/` y `deploy/platform/observability/`; la ruta a Grafana es N/A en dev-lite (Fase 6 suspendida), la ruta a Slack está disponible; tú debes: configurar el webhook de Slack y ajustar las reglas |
| P7.4 | PSA restricted, non-root/rootfs de solo lectura, RBAC, kube-bench | Ya está en `deploy/base/` + `deploy/platform/security/` + `deploy/platform/namespaces/` (`restricted` en `store`; los charts de plataforma baseline/privileged con auditoría restricted); tú debes: ejecutar kube-bench en los nodos y corregir lo que encuentres |
| P7.5 | TLS de cert-manager en el ingress; mTLS opcional | Ya está en `deploy/platform/security-core/` + `deploy/base/`; tú debes: poner DNS real + emisor/correo ACME; mTLS es opcional/manual |
| P7.6 | Usuarios de BD con privilegio mínimo; secretos en SOPS/External Secrets | Ya está en `deploy/platform/operators/data/` + `deploy/base/externalsecret.yaml` + `docs/secrets-and-access.md`; tú debes: crear/rotar usuarios y contraseñas de la BD |
| P7.7 | Autenticación de API y rate limiting en el ingress | Ya está en `deploy/base/` + `deploy/platform/security/`; tú debes: emitir credenciales/tokens reales de la API |
| P7.8 | Trivy, verificación cosign (Kyverno), Dependabot | Ya está en `.github/workflows/{ci,release}.yml` + `deploy/platform/security/`; tú debes: habilitar Dependabot en la configuración de GitHub |
| P8.1 | Compose + K3s en paralelo; pesos de DNS graduales | Ya está en `docs/runbooks/deploy.md`, `docs/runbooks/rollback.md`; tú debes: cambiar los pesos en tu proveedor de DNS y decidir el cutover |
| P8.2 | Llevar los escenarios de resilience-lab a Kubernetes; verificar SLOs | Ya está en `docs/chaos-kubernetes.md`; dev-lite ejecuta experimentos de pod/red/recursos/caché; drenaje de nodo, quórum Galera 2/3 y SLO HA 99.9% son N/A (mira `docs/dev-lite-profile.md`); tú debes: ejecutar los experimentos después de la migración |
| P8.3 | Probar backup/restore de MariaDB, MongoDB, definiciones de RabbitMQ | Ya está en `docs/backup-restore.md`; tú debes: hacer una prueba de restauración con backups reales |
| P8.4 | Runbooks: deploy, rollback, pérdida de nodo, backlog de cola, incidente de seguridad | Ya está en `docs/runbooks/{deploy,rollback,node-loss,queue-backlog,security-incident}.md` |
| P8.5 | Retirar HAProxy/Keepalived de la ruta de producción | Ya está en `docs/runbooks/deploy.md`, `docs/runbooks/rollback.md`; tú debes: dar el visto bueno de DNS, esperar el período de estabilización y luego detener los contenedores antiguos en el host de Compose |

---

## 6. Mantener Compose para el desarrollo local

Nada en la migración elimina `docker-compose.yml`; se queda intacto en
`../distributedsystems-main/`. Úsalo igual que siempre para el desarrollo
diario:

```sh
docker compose up -d --build   # solo dev local (lo ejecutas tú)
curl -fsS http://localhost/api/health
```

Reglas:

- No copies las contraseñas de `.env` de Compose a Git; migra las
  a SOPS / External Secrets como se describe en `docs/secrets-and-access.md`.
- No levantes el stack completo de Compose y el stack completo de dev de K3s al mismo tiempo
  en la misma máquina de 8 GB.
- Mantén el stack de Compose disponible durante el cutover como objetivo de rollback; solo se
  quita de la *ruta de producción* después del período de estabilización (P8.5).

---

## 7. Verificación de preparación sin ejecutar suites de pruebas

Estas son comprobaciones de solo lectura. Te confirman que la plataforma está arriba; **no**
validan que todo funcione bien ni ejecutan las suites de resiliencia/pruebas.

```sh
# Clúster y GitOps
kubectl get nodes -o wide
flux get kustomizations -A
kubectl -n flux-system get gitrepositories,helmrepositories -o wide

# Cargas de trabajo y capa de datos
kubectl -n store get deploy,pods,svc,ingress -o wide
kubectl -n store-data get pods,pvc -o wide
kubectl -n observability get pods -o wide
kubectl -n security get pods -o wide

# Salud web a través del ingress (nginx devuelve 200 cuando está sirviendo)
curl -fsS https://store.dev.example.com/healthz

# Las sondas de la API están en el Service de la API, no pasan por el ingress; usa port-forward
kubectl -n store port-forward svc/api 8080:8080 &
curl -fsS http://127.0.0.1:8080/healthz
curl -fsS http://127.0.0.1:8080/readyz
```

Lo que deberías ver: **1 nodo `Ready` en dev-lite (3 en HA/prod)**, todas las
Kustomizations en `Ready=True` salvo las que están suspendidas a propósito
(`observability-configs`, `keda-*`, `queue-monitoring` en dev), ningún pod en
`CrashLoopBackOff`/`Pending`, `/healthz` devuelve 200, `/readyz` devuelve
200 solo cuando las dependencias de base de datos/cola están accesibles. Si alguna comprobación falla,
sigue `docs/runbooks/deploy.md` antes de continuar con el cutover.

**Fuera de alcance de esta guía:** `resilience-lab/`,
las pruebas unitarias de `ci.yml`, pruebas de carga, experimentos de Chaos Mesh/Litmus y la prueba de
restauración de backup. Eso lo ejecutas tú después de la migración.

---

## 8. Resumen de rollback

1. **Cambio de aplicación/configuración:** haz `git revert <commit>` sobre el commit que
   cambió `clusters/`, `deploy/` o las etiquetas de imagen, haz push a la rama rastreada
   y deja que Flux reconcilie. Mira `docs/runbooks/rollback.md`.
2. **Problema solo de imagen:** revierte la actualización de etiqueta en la ruta de GitOps (o vuelve a lanzar
   la etiqueta de release anterior) y reconcilia Flux; no hay cambios de datos.
3. **Problema de infraestructura:** revierte el commit de Terraform, revisa la etapa
   correcta con `make plan ENV=<env>` (etapa 1) o `make plan-platform ENV=<env>`
   (etapa 2), y aplica esa etapa con la aprobación de siempre. Nunca ejecutes
   `terraform destroy` como rollback.
4. **Problema de tráfico:** vuelve a poner los pesos de DNS hacia el entorno de Compose y
   sigue `docs/runbooks/rollback.md` para verificar.
5. **Corrupción de datos:** solo como último recurso — detén los escritores, restaura desde
   [docs/backup-restore.md](../03-referencia/backup-restore.md), verifica la salud del clúster
   y luego vuelve a habilitar el tráfico. No combines una restauración de datos con un rollback de código
   en el mismo paso.
6. **Incidente de seguridad:** sigue primero `docs/runbooks/security-incident.md`;
   tiene prioridad sobre la disponibilidad.

Ningún comando de rollback de esta guía se ejecutó al escribirla.

---

## 9. Documentos relacionados

- [MIGRATION-CHECKLIST.md](./MIGRATION-CHECKLIST.md) — cada casilla del plan con su estado
- [docs/runbooks/deploy.md](../03-referencia/runbooks/deploy.md)
- [docs/runbooks/rollback.md](../03-referencia/runbooks/rollback.md)
- [docs/runbooks/node-loss.md](../03-referencia/runbooks/node-loss.md)
- [docs/runbooks/queue-backlog.md](../03-referencia/runbooks/queue-backlog.md)
- [docs/runbooks/security-incident.md](../03-referencia/runbooks/security-incident.md)
- [docs/backup-restore.md](../03-referencia/backup-restore.md)
- [docs/chaos-kubernetes.md](../03-referencia/chaos-kubernetes.md)
- [docs/slo.md](../03-referencia/slo.md)
- [docs/secrets-and-access.md](../03-referencia/secrets-and-access.md)
- [Makefile](../../Makefile) — atajos de conveniencia; sin targets de prueba, sin targets destructivos
