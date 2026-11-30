# Checklist de migración (una línea por casilla del plan)

Fuente: [PLATFORM-MIGRATION-PLAN.md](../../../distributedsystems-main/PLATFORM-MIGRATION-PLAN.md) (se mantiene en el repositorio de Compose). Para ver el contexto completo
y el orden: [MIGRATION.md](./MIGRATION.md).

**Cómo leer los estados — léelo antes de marcar nada:**

- **Aquí no hay nada verificado como funcionando.** Ninguna casilla se ha ejecutado, probado
  ni comprobado. Todas se quedan sin marcar hasta que completes los pasos como operador.
- `Ya está en <ruta>` significa que ese archivo existe en la ruta indicada. Es solo presencia de código, no un despliegue ni un resultado de pruebas.
- `tú debes <acción>` significa que te toca hacerlo fuera de este
  repositorio (infraestructura, DNS, credenciales, configuración de GitHub o validación
  posterior). Varios puntos mezclan las dos cosas a propósito: el código existe, pero sigue faltando un prerrequisito externo.
- Los IDs (`P0.1` ... `P8.5`) coinciden con la tabla de mapeo en `MIGRATION.md`.
- **Perfil que realmente se ejecutó: `ultra-lite`** (K3s directo en WSL / 2 GB).
  Los resultados reales están en [docs/acta-pruebas-ultra-lite.md](../02-ultra-lite/acta-pruebas-ultra-lite.md)
  y el detalle de RAM en [docs/ultra-lite-2gb.md](../02-ultra-lite/ultra-lite-2gb.md).
- **Las rutas de la plataforma completa** (`infra/`, `clusters/`,
  `deploy/platform/`, `deploy/overlays/`, `.github/`) se quitaron después de
  verificar el perfil lite. Aparecen abajo como descripción del plan original,
  no como archivos que puedas ejecutar en este workspace.

## Fase 0 — Prerrequisitos

- [ ] P0.1 Contenerizar con imágenes versionadas, mínimas y non-root para `web` y `application`; añadir `/healthz` y `/readyz` a la API — Ya está en `application/Dockerfile`, `application/index.js`, `web/Dockerfile`; tú debes: verificar los endpoints después del despliegue.
- [ ] P0.2 Dejar la configuración de la API en modo 12-factor (solo variables de entorno, sin hosts hardcodeados) — Ya está en `application/index.js` + `deploy/base/` ConfigMaps/Deployments; tú debes: confirmar que no queda ningún host de ejemplo en los valores de entorno.
- [ ] P0.3 Definir registro (GHCR) y etiquetado de imágenes (`sha-<commit>` + semver) — Ya está en `.github/workflows/release.yml` y las etiquetas de imagen de `deploy/base/`; tú debes: crear/autorizar los paquetes GHCR `ghcr.io/jesus16218/sistemasdistribuidos/{api,web,worker}`.

## Fase 1 — IaC con Terraform

- [ ] P1.1 Crear `infra/terraform/` con módulos `network`, `k3s-nodes`, `flux-bootstrap`, `storage` — Ya está en `infra/terraform/modules/{network,k3s-nodes,flux-bootstrap,storage}`.
- [ ] P1.2 Aprovisionar 3 nodos server e instalar K3s con alta disponibilidad de etcd embebido — Ya está en `infra/terraform/modules/k3s-nodes` + `infra/terraform/envs/{dev,prod}`; dev-lite levanta **1 VM** (sin HA, las comprobaciones de HA son N/A), prod mantiene 3; tú debes: proporcionar VMs libvirt/cloud y acceso SSH, luego ejecutar la etapa 1 `make plan ENV=dev` / `make apply ENV=dev` (si ya hay 3 VMs, esto elimina 2).
- [ ] P1.3 Estado remoto con bloqueo; workspaces/tfvars separados para dev y prod — Ya está en `infra/terraform/bootstrap/` + `infra/terraform/envs/{dev,prod}`; tú debes: crear el bucket S3 y la tabla DynamoDB (aquí ya está configurado Silo local + DynamoDB Local).
- [ ] P1.4 Hacer bootstrap de FluxCD con el proveedor `flux` de Terraform — Ya está en `infra/terraform/modules/flux-bootstrap` + `clusters/{dev,prod}`; tú debes: después de `make fetch-kubeconfig ENV=dev`, ejecutar la etapa 2 `make plan-platform ENV=dev` / `make apply-platform ENV=dev`.
- [ ] P1.5 Ejecutar `terraform fmt`, `validate`, `tflint`, `checkov` en CI — Ya está en `.github/workflows/ci.yml` y `.github/workflows/terraform.yml`; tú debes: revisar los resultados de CI en un PR real.
- [ ] P1.local Alternativa local: `minikube start --nodes 1` para dev-lite (`--nodes 3` solo para ensayar HA) — tú debes: levantar Minikube si quieres; no forma parte del objetivo HA y no se ejecutó aquí.

## Fase 2 — Cargas de trabajo en Kubernetes

- [ ] P2.1 Añadir `deploy/` (base + overlays dev/prod) para web, API, worker, ConfigMaps, Services, Ingress — Ya está en `deploy/base/`, `deploy/overlays/dev/`, `deploy/overlays/prod/`.
- [ ] P2.2 Reemplazar HAProxy + Keepalived por Service/Ingress (Traefik) y VIP de MetalLB — Ya está en `deploy/base/` y `deploy/platform/`; tú debes: asignar un rango de IP de MetalLB y reemplazar los nombres DNS de ejemplo.
- [ ] P2.3 Definir requests/limits, probes de liveness/readiness, HPAs, PDBs, topology spread — Ya está en `deploy/base/` y `deploy/overlays/{dev,prod}/` (dev reducido para 8 GB); tú debes: validar los límites con carga real.
- [ ] P2.4 Desplegar la capa de datos con operadores: MariaDB Galera + proxy, replica set de MongoDB, Redis Sentinel, operador de RabbitMQ — Ya está en `deploy/platform/operators/` y `deploy/platform/rabbitmq/`; tú debes: verificar la salud de los operadores y las credenciales.
- [ ] P2.5 Añadir NetworkPolicies (denegación por defecto, permisos explícitos por capa) — Ya está en `deploy/base/networkpolicies.yaml`; tú debes: confirmar que las políticas no bloquean los flujos que sí deben pasar.

## Fase 3 — Colas

- [ ] P3.1 Desplegar RabbitMQ (3 réplicas, colas quorum, volúmenes persistentes) — Ya está en `deploy/platform/rabbitmq/cluster.yaml` y `definitions.yaml`; el parche de Flux en dev pone `replicas: 1` y PVC de `1Gi` (3 es el objetivo HA en prod); tú debes: usar una sola réplica de Longhorn.
- [ ] P3.2 Añadir el servicio `worker/` y código de publicación en `application/index.js` — Ya está en `worker/` y `application/index.js`.
- [ ] P3.3 Definir exchanges, colas, DLQs y esquemas de mensajes en control de versiones — Ya está en las definiciones/topología de `deploy/platform/rabbitmq/` y en `worker/`.
- [ ] P3.4 Añadir alertas de profundidad de cola, retraso de consumidores y DLQ — Ya está en `deploy/platform/observability/` y `docs/slo.md`.
- [ ] P3.5 Escalar workers automáticamente según la profundidad de la cola (KEDA, opcional) — Ya está en `deploy/platform/operators/keda/` y `deploy/platform/autoscaling/`; ambas etapas de Flux están suspendidas por defecto. tú debes: reanudarlas después del cutover y eliminar el HPA del worker; mira `deploy/platform/autoscaling/README.md`.

## Fase 4 — CI/CD con GitHub Actions

- [ ] P4.1 `ci.yml` en PRs: lint, pruebas unitarias, build, Trivy, `terraform validate`, `kubeconform` — Ya está en `.github/workflows/ci.yml`; tú debes: ejecutar/revisar las suites de pruebas más adelante; aquí no se ejecutó ninguna prueba.
- [ ] P4.2 `release.yml` en `main`: push a GHCR, cosign, SBOM, actualización de etiqueta GitOps — Ya está en `.github/workflows/release.yml`; tú debes: configurar los permisos de GHCR y revisar el commit automático.
- [ ] P4.3 Usar OIDC hacia cloud/registro; evitar credenciales de larga duración — Ya está en `.github/workflows/{ci,release,terraform}.yml` + `docs/secrets-and-access.md`; tú debes: configurar la confianza OIDC de GitHub y los roles cloud.
- [ ] P4.4 Comentario de `terraform plan` en PRs; `apply` solo desde `main` protegido con aprobación manual — Ya está en `.github/workflows/terraform.yml`; tú debes: habilitar la protección de ramas y un entorno protegido con aprobadores.
- [ ] P4.5 Alternativa de Jenkins fuera de alcance — Queda fuera de alcance por decisión; no hay archivos de Jenkins.

## Fase 5 — GitOps con FluxCD

- [ ] P5.1 Bootstrap del clúster: `clusters/<env>/` tiene `GitRepository`/`Kustomization`; Terraform solo hace bootstrap de Flux — Ya está en `clusters/{dev,prod}/` e `infra/terraform/modules/flux-bootstrap`.
- [ ] P5.2 Promoción entre entornos: `dev` sigue `main`, `prod` sigue tags/rama `release` con aprobación por PR — Ya está en `clusters/{dev,prod}/` + `.github/workflows/release.yml`; tú debes: hacer cumplir la protección de ramas/política de etiquetas en GitHub.
- [ ] P5.3 Automatización de imágenes: `ImageRepository`, `ImagePolicy`, `ImageUpdateAutomation` — Ya está en `clusters/{dev,prod}/`; tú debes: darle a Flux un token de lectura de GHCR si los paquetes son privados.
- [ ] P5.4 Orden de dependencias: operadores → capa de datos → colas → apps → configuraciones de observabilidad — Ya está en las Kustomizations de `clusters/{dev,prod}/` que referencian `deploy/platform/` y `deploy/base/`.
- [ ] P5.5 Corrección de drift y rollback con `git revert` — Ya está en `docs/runbooks/deploy.md` y `docs/runbooks/rollback.md`; tú debes: mantener la disciplina del equipo — nada de `kubectl edit` directo sobre objetos gestionados por Flux.
- [ ] P5.6 Secretos: SOPS (age) o External Secrets con desencriptado de Flux — Ya está en `docs/secrets-and-access.md`, `deploy/platform/security-core/`, `deploy/base/externalsecret.yaml` y `deploy/platform/operators/data/externalsecrets.yaml`; tú debes: generar la clave age, crear `.sops.yaml` y proporcionar credenciales del almacén de secretos externo.
- [ ] P5.7 Notificaciones: `Provider`/`Alert` de Flux hacia Slack/estado de commit en GitHub — Ya está en `clusters/{dev,prod}/`; tú debes: crear el secreto del webhook de Slack.

## Fase 6 — Observabilidad (OpenTelemetry + LGTM)

> **N/A en dev-lite:** la Fase 6 está suspendida por decisión del profesor. Las
> casillas P6.1–P6.6 solo se marcan si reactivas el stage con más RAM; mira
> [docs/dev-lite-profile.md](../03-referencia/dev-lite-profile.md).

- [ ] P6.1 Desplegar el stack estilo LGTM con Helm gestionado por Flux; gateway Alloy/OTel Collector — Ya está en `deploy/platform/observability/`; tú debes: aplicar el dimensionamiento reducido de dev antes de usar un host de 8 GB.
- [ ] P6.2 Instrumentar API Node (`@opentelemetry/sdk-node`), Nginx (`ngx_otel_module`), SDK de navegador — Ya está en `application/telemetry.js`, `worker/telemetry.js`, `web/nginx.conf.template`, `web/Dockerfile`, `web/telemetry.js` y `web/catalog.js`.
- [ ] P6.3 OTel Collector DaemonSet + Deployment, entrada OTLP, salida a Tempo/Mimir/Loki, `k8sattributes` — Ya está en `deploy/platform/observability/`.
- [ ] P6.4 Dashboards: métricas RED, tasa de aciertos de caché, salud de Galera, profundidad de RabbitMQ, saturación; alertas — Ya está en `deploy/platform/observability/`.
- [ ] P6.5 Definir SLOs y alertas de burn-rate — Ya está en `docs/slo.md` + reglas de alertas en `deploy/platform/observability/`.
- [ ] P6.6 Mantener Nagios como monitor externo de **caja negra** — Ya está en `deploy/platform/observability/nagios-external/`; tú debes: desplegarlo fuera de la ruta de la aplicación y configurar URLs/tokens reales.

## Fase 7 — Seguridad

- [ ] P7.1 Desplegar Wazuh manager/indexer/dashboard en `security` más DaemonSet de agentes — Ya está en `deploy/platform/wazuh/`.
- [ ] P7.2 Habilitar FIM, detección de vulnerabilidades, rootcheck, ingesta de logs de Kubernetes/auditoría — Ya está en `deploy/platform/wazuh/`; tú debes: habilitar el registro de auditoría de la API de K3s en los nodos y confirmar que los logs llegan.
- [ ] P7.3 Integrar alertas de Wazuh con Grafana/Slack; ajustar reglas con cuidado — Ya está en `deploy/platform/wazuh/` + `deploy/platform/observability/`; la ruta a Grafana es N/A en dev-lite (Fase 6 suspendida), la ruta a Slack está disponible; tú debes: configurar el webhook de Slack y ajustar las reglas.
- [ ] P7.4 Endurecimiento del clúster: PSA `restricted`, non-root, root FS de solo lectura, RBAC, kube-bench — Ya está en `deploy/base/` + `deploy/platform/security/` + `deploy/platform/namespaces/`; `restricted` se aplica en `store`, los namespaces de charts de plataforma usan `baseline` (MetalLB `privileged`) con auditoría/warn `restricted` para que los pods de terceros puedan arrancar; tú debes: ejecutar kube-bench en los nodos y corregir lo que encuentres.
- [ ] P7.5 TLS con cert-manager en el ingress; mTLS opcional — Ya está en `deploy/platform/security-core/` + `deploy/base/`; tú debes: poner DNS real y emisor/correo ACME; mTLS es opcional/manual.
- [ ] P7.6 Usuarios de MongoDB/Redis/MariaDB con privilegio mínimo; secretos en SOPS/External Secrets — Ya está en `deploy/platform/operators/data/`, `deploy/base/externalsecret.yaml` y `docs/secrets-and-access.md`; tú debes: crear y rotar los usuarios/contraseñas reales de las bases de datos (la contraseña de Redis la comparten el chart y la app).
- [ ] P7.7 Autenticación de API y rate limiting en el ingress — Ya está en `deploy/base/` + `deploy/platform/security/`; tú debes: emitir credenciales/tokens reales de la API.
- [ ] P7.8 Cadena de suministro: Trivy, verificación de cosign con Kyverno, Dependabot — Ya está en `.github/workflows/{ci,release}.yml` + `deploy/platform/security/`; tú debes: habilitar Dependabot en la configuración del repositorio en GitHub.

## Fase 8 — Cutover y validación

- [ ] P8.1 Ejecutar Compose y K3s en paralelo; mover el tráfico poco a poco con pesos de DNS — Ya está en `docs/runbooks/deploy.md` y `docs/runbooks/rollback.md`; tú debes: cambiar los pesos de DNS y tomar la decisión del cutover.
- [ ] P8.2 Llevar los escenarios de resilience-lab a Kubernetes y verificar SLOs — Ya está en `docs/chaos-kubernetes.md`; dev-lite ejecuta experimentos de pod/red/recursos/caché; drenaje de nodo, quórum Galera 2/3 y SLO HA 99.9% son N/A; tú debes: instalar Chaos Mesh/Litmus y ejecutar los experimentos después de la migración; aquí no se ejecutó nada.
- [ ] P8.3 Probar backup/restore de MariaDB, MongoDB y definiciones de RabbitMQ — Ya está en `docs/backup-restore.md`; tú debes: hacer una prueba de restauración con backups reales y anotar RTO/RPO.
- [ ] P8.4 Escribir runbooks: deploy, rollback, pérdida de nodo, backlog de cola, incidente de seguridad — Ya está en `docs/runbooks/{deploy,rollback,node-loss,queue-backlog,security-incident}.md`.
- [ ] P8.5 Retirar los contenedores HAProxy/Keepalived de la ruta de producción — Ya está en `docs/runbooks/deploy.md` y `docs/runbooks/rollback.md`; tú debes: dar el visto bueno después del período de estabilización y detener los contenedores antiguos en el host de Compose.

## Puerta final (todo manual, nada verificado)

- [ ] Todos los prerrequisitos externos de la sección 2 de `MIGRATION.md` están disponibles: VMs, estado S3/DynamoDB, DNS, IPs de MetalLB, GHCR/OIDC, protección en GitHub, claves age/SOPS, webhook de Slack, emisor ACME, contraseñas reales.
- [ ] Ya ejecutaste las suites de pruebas de CI y los escenarios de caos en Kubernetes, y aceptaste los resultados de SLO en `docs/slo.md`. En dev-lite, los escenarios HA/quorum y los SLO de la Fase 6 son N/A (mira `docs/dev-lite-profile.md`).
- [ ] Ya completaste y documentaste al menos una prueba de restauración siguiendo `docs/backup-restore.md`.
- [ ] Ya revisaste `docs/secrets-and-access.md` y reemplazaste todos los valores de ejemplo antes de cualquier despliegue compartido.
