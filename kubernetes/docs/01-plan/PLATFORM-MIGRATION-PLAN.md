# Plan de migración de la plataforma: Kubernetes, colas, IaC, CI/CD, observabilidad y seguridad

Este plan complementa [ToDo.md](../../../distributedsystems-main/ToDo.md). Aquí se describe cómo llevar el stack basado en Compose (mira el [README.md](../../../distributedsystems-main/README.md)) a Kubernetes con las tecnologías de abajo. Docker Compose se queda como entorno de desarrollo local.

> **Cómo quedó en la máquina real (2 GB):** el orden de abajo es el deseado para
> la plataforma completa. Aquí no se pudo seguir tal cual: primero se desplegó
> todo con `kubectl apply -k` en K3s directo y después se añadió Flux en versión
> mínima, solo para reconciliar `deploy/ultra-lite`. Por eso la frase «todo lo
> que viene después se despliega vía Git» era cierta en el plan, pero **no** en
> el stack que corrió. El estado real de cada fase está en
> [gitops-lite.md](../02-ultra-lite/gitops-lite.md) y en el
> [acta de pruebas](../02-ultra-lite/acta-pruebas-ultra-lite.md).

## Decisiones de tecnología

| Área | Elección | Por qué |
|------|--------|-----------|
| Clúster | **K3s** (3 nodos; Minikube solo para pruebas rápidas de un solo desarrollador) | Es ligero, multinodo y te da semántica real de alta disponibilidad (etcd embebido) |
| IaC | **Terraform** (compatible con OpenTofu) | Tiene proveedores maduros para hosts de K3s, Helm, Kubernetes y recursos cloud/VM |
| GitOps | **FluxCD** | Reconcilia el estado del clúster desde Git con un modelo pull |
| CI/CD | **GitHub Actions** | El repositorio ya está en GitHub; no hay que mantener otro servidor |
| Colas | **RabbitMQ** (Cluster Operator) | Colas durables, reintentos y dead-letter; NATS JetStream queda como alternativa |
| Observabilidad | **OpenTelemetry + Grafana LGTM** (Loki, Grafana, Tempo, Mimir) | Logs, métricas y trazas unificados; Nagios se queda para chequeos externos de caja negra |
| Seguridad | **Wazuh** (+ controles nativos de Kubernetes) | IDS en host/contenedor, FIM, detección de vulnerabilidades y cumplimiento |

## Arquitectura objetivo

```mermaid
flowchart LR
    gh[Repositorio en GitHub] -->|push / PR| gha[GitHub Actions<br/>compila, prueba, escanea y sube la imagen]
    gha --> reg[(Registro de contenedores)]
    gha -->|actualiza la etiqueta de imagen en Git| gitops[Manifiestos de GitOps]
    tf[Terraform] -->|aprovisiona nodos, K3s y Flux| k3s
    flux[FluxCD] -->|reconcilia| k3s
    gitops --> flux

    subgraph k3s["Clúster K3s (3 o más nodos)"]
        ing[Ingress + TLS] --> web[Deployment de Nginx]
        ing --> api[Deployment de la API]
        api --> redis[(Redis HA)]
        api --> galera[(MariaDB Galera + proxy)]
        api -->|publica| mq[[RabbitMQ]]
        mq --> worker[Deployment del worker]
        worker --> mongo[(Réplica de MongoDB)]
        worker --> redis
        web & api & worker -->|OTLP| otel[OTel Collector]
        otel --> lgtm[Loki / Tempo / Mimir / Grafana]
        wazuhagent[Agentes Wazuh como DaemonSet] --> wazuh[Wazuh manager + indexer + dashboard]
    end
    nagios[Comprobaciones externas con Nagios] --> ing
```

## Casos de uso para las colas

1. **Escritura asíncrona de reseñas**: el `POST` de la reseña → la API valida y publica en
   `reviews.created`; un worker lo guarda en MongoDB. Aquí conviene añadir claves de idempotencia,
   reintentos con backoff y una cola de dead-letter (`reviews.dlq`).
2. **Invalidación de caché**: cuando cambia el catálogo se publica `catalog.changed`; los workers
   (o los pods de la API mediante un exchange fan-out) borran las claves de Redis afectadas.
3. **Calentamiento de caché / protección contra stampede**: un solo worker consume
   `catalog.refresh` y vuelve a llenar la caché, así los fallos de caché no golpean todos
   a MariaDB al mismo tiempo (esto atiende el punto 4 del ToDo).

## Fases

### Fase 0 – Prerrequisitos
- [ ] Contenerizar con imágenes versionadas, mínimas y non-root para `web` y
  `application`; añadir endpoints `/healthz` y `/readyz` a la API.
- [ ] Dejar la configuración de la API en modo 12-factor (solo variables de entorno, sin hosts hardcodeados).
- [ ] Definir el registro (GHCR) y el etiquetado de imágenes (`sha-<commit>` + semver).

### Fase 1 – IaC con Terraform
- [ ] Crear `infra/terraform/` con módulos: `network`, `k3s-nodes`,
  `flux-bootstrap`, `storage`.
- [ ] Aprovisionar 3 nodos server (VMs o multipass/libvirt local) e instalar K3s
  con alta disponibilidad de etcd embebido.
- [ ] Usar estado remoto con bloqueo; separar workspaces/tfvars para `dev` y
  `prod`.
- [ ] Hacer bootstrap de FluxCD con el proveedor `flux` de Terraform.
- [ ] Ejecutar `terraform fmt`, `validate`, `tflint` y `checkov` en CI.
- Alternativa local: `minikube start --nodes 3` para pruebas de desarrollo.

### Fase 2 – Cargas de trabajo en Kubernetes
- [ ] Añadir `deploy/` (base de Kustomize + overlays `dev`/`prod`) o charts de Helm para:
  web, API, worker, ConfigMaps, Services, Ingress.
- [ ] Reemplazar HAProxy + Keepalived por Service/Ingress (Traefik ya viene con K3s)
  y MetalLB para una VIP en bare metal.
- [ ] Definir requests/limits de recursos, probes de liveness/readiness, HPAs,
  PodDisruptionBudgets y restricciones de distribución por topología (topology spread).
- [ ] Desplegar la capa de datos con operadores: MariaDB Operator (Galera) con
  MaxScale/ProxySQL, MongoDB Community Operator (replica set), Redis
  Sentinel/operador, RabbitMQ Cluster Operator.
- [ ] Añadir NetworkPolicies (denegación por defecto, permisos explícitos por capa).

### Fase 3 – Colas
- [ ] Desplegar RabbitMQ (3 réplicas, colas quorum, volúmenes persistentes).
- [ ] Añadir un servicio `worker/`; añadir código de publicación en
  [index.js](../../../distributedsystems-main/application/index.js).
- [ ] Definir exchanges, colas, DLQs y esquemas de mensajes en control de versiones.
- [ ] Añadir alertas de profundidad de cola, retraso de consumidores y DLQ.
- [ ] Escalar workers automáticamente según la profundidad de la cola (KEDA, opcional).

### Fase 4 – CI/CD con GitHub Actions
- [ ] `ci.yml` en PRs: lint, pruebas unitarias, build de imágenes, escaneo de imágenes con Trivy,
  `terraform validate`, `kubeconform` sobre los manifiestos.
- [ ] `release.yml` en `main`: construir y subir imágenes a GHCR, firmar con cosign,
  generar SBOM y luego hacer commit de la nueva etiqueta de imagen en la ruta de GitOps (o dejar que la
  automatización de imágenes de Flux lo haga).
- [ ] Usar OIDC hacia cloud/registro; evitar credenciales de larga duración en los secretos del repo
  siempre que sea posible.
- [ ] Comentario con `terraform plan` en PRs; `apply` solo desde `main` protegido con
  aprobación manual.
- [ ] La alternativa opcional con Jenkins queda fuera de alcance salvo que aparezca un
  requisito de self-hosted.

### Fase 5 – GitOps con FluxCD
Casos de uso a implementar:
- [ ] **Bootstrap del clúster**: `clusters/<env>/` contiene los objetos `GitRepository` y
  `Kustomization` de Flux; Terraform solo hace bootstrap de Flux.
- [ ] **Promoción entre entornos**: `dev` sigue `main`; `prod` sigue tags o una
  rama `release`, con aprobación por PR como puerta de promoción.
- [ ] **Automatización de imágenes**: `ImageRepository`, `ImagePolicy`,
  `ImageUpdateAutomation` para actualizar etiquetas en Git.
- [ ] **Orden de dependencias**: cadena `dependsOn` — operadores → capa de datos →
  colas → apps → configuraciones de observabilidad.
- [ ] **Corrección de drift y rollback**: los cambios manuales con `kubectl` se revierten;
  el rollback se hace con `git revert`.
- [ ] **Secretos**: SOPS (age) o External Secrets con desencriptado de Flux.
- [ ] **Notificaciones**: `Provider`/`Alert` de Flux hacia Slack/estado de commit en GitHub.

### Fase 6 – Observabilidad (OpenTelemetry + LGTM)
- [ ] Desplegar el stack estilo `grafana/lgtm` con Helm (Loki, Tempo, Mimir, Grafana)
  gestionado por Flux; Alloy o el OTel Collector como gateway.
- [ ] Instrumentar con OpenTelemetry:
  - API Node.js: auto-instrumentación con `@opentelemetry/sdk-node` (HTTP, Redis,
    MySQL, MongoDB, AMQP) con propagación de contexto en los headers de mensajes de RabbitMQ.
  - Nginx: `ngx_otel_module` para iniciar/continuar `traceparent`.
  - Navegador: `@opentelemetry/sdk-trace-web`, reemplazando los headers de trazado
    personalizados y la UI en [catalog.js](../../../distributedsystems-main/web/catalog.js).
- [ ] OTel Collector como DaemonSet (agente) + Deployment (gateway): entrada OTLP;
  trazas → Tempo, métricas → Mimir, logs → Loki. Añadir el procesador `k8sattributes`.
- [ ] Dashboards: métricas RED por servicio, tasa de aciertos de caché, salud del clúster
  Galera, profundidad de RabbitMQ, saturación de nodos/pods. Alertas vía Grafana/Alertmanager.
- [ ] Definir SLOs (por ejemplo, latencia p95, disponibilidad) y alertas de burn-rate.
- [ ] Nagios: mantenerlo como monitor externo de **caja negra** (HTTP, expiración de TLS,
  accesibilidad de la API de Kubernetes) fuera del clúster, llevando las comprobaciones de
  [architecture.cfg](../../../distributedsystems-main/nagios/architecture.cfg). Evita duplicar alertas de métricas dentro del clúster.

### Fase 7 – Seguridad
- [ ] Desplegar Wazuh (manager, indexer, dashboard) con Helm/manifiestos en un
  namespace dedicado; agentes de Wazuh como DaemonSet en cada nodo.
- [ ] Habilitar FIM, detección de vulnerabilidades, rootcheck, ingesta de logs de Kubernetes/auditoría;
  enviar los logs de auditoría de K3s a Wazuh.
- [ ] Integrar alertas de Wazuh con Grafana/Slack; ajustar reglas y respuesta
  activa con cuidado.
- [ ] Endurecimiento del clúster: Pod Security Admission `restricted`, contenedores
  non-root, root FS de solo lectura, RBAC con privilegio mínimo, benchmark CIS con
  kube-bench.
- [ ] TLS con cert-manager en el ingress; mTLS entre servicios (malla opcional).
- [ ] Usuarios de MongoDB/Redis/MariaDB con privilegio mínimo; secretos en SOPS/External
  Secrets (resuelve el punto 6 del ToDo).
- [ ] Autenticación de API y rate limiting en el ingress.
- [ ] Cadena de suministro: Trivy en CI, verificación de firmas cosign (política de Kyverno),
  Dependabot.

### Fase 8 – Cutover y validación
- [ ] Ejecutar Compose y K3s en paralelo; mover el tráfico poco a poco con pesos de DNS.
- [ ] Llevar los escenarios de [resilience-lab](../../../distributedsystems-main/resilience-lab/README.md) a
  Kubernetes (matar pods/nodos con Chaos Mesh o Litmus) y verificar los SLOs.
- [ ] Probar backup/restore de MariaDB, MongoDB y definiciones de RabbitMQ.
- [ ] Escribir runbooks: despliegue, rollback, pérdida de nodo, backlog de cola, incidente
  de seguridad.
- [ ] Retirar los contenedores HAProxy/Keepalived de la ruta de producción.

## Estructura propuesta del repositorio

```text
infra/terraform/{modules,envs/dev,envs/prod}
clusters/{dev,prod}/            # Flux entrypoints
deploy/{base,overlays/dev,overlays/prod}
deploy/platform/{operators,rabbitmq,observability,wazuh,cert-manager}
worker/                          # queue consumer
.github/workflows/{ci.yml,release.yml,terraform.yml}
```

## Orden sugerido

1. Fase 0 y 1 (imágenes, Terraform, K3s).
2. Bootstrap de la Fase 5 (Flux) para que todo lo demás se despliegue vía Git.
3. Fase 2 (apps sin estado, luego operadores de datos).
4. Fase 4 (CI/CD) en paralelo con la Fase 2.
5. Fase 6 (OTel + LGTM) antes de meter colas, para que el trabajo de colas sea trazable.
6. Fase 3 (RabbitMQ + worker).
7. Fase 7 (Wazuh y endurecimiento), y después el cutover de la Fase 8.

**Orden que se pudo ejecutar con 2 GB:** Fase 0 → K3s directo → Fases 2, 3 y 7
parcial → Fases 4 y 5 en versión lite → verificación y prueba de drift. La Fase
1 quedó N/A, la 6 se saltó por decisión del profesor y la 8 necesita el entorno
de producción. El detalle está en
[gitops-lite.md](../02-ultra-lite/gitops-lite.md).
