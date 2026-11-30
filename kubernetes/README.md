# Stack migrado a K3s — perfil ultra-lite (2 GB)

Esta es la versión que **sí se pudo correr**: una adaptación del
[plan completo de migración](docs/01-plan/PLATFORM-MIGRATION-PLAN.md) a un WSL
con 2 GB de RAM. El Compose original sigue intacto en
`../distributedsystems-main`.

## Empieza aquí

- **[Índice de toda la documentación](docs/README.md)** — dice qué es cada `.md` y en qué orden leerlo.
- **[Por qué solo 2 GB](docs/02-ultra-lite/ultra-lite-2gb.md)** — RAM, recortes y solución de problemas.
- **[Acta de 14 pruebas reales](docs/02-ultra-lite/acta-pruebas-ultra-lite.md)** — evidencia de lo que funciona.
- **[Guía del plan en español](docs/01-plan/MIGRATION-ES.md)** — qué fases se pidieron y cuáles quedaron N/A.
- **[GitOps lite](docs/02-ultra-lite/gitops-lite.md)** — la parte de GitHub (Fases 4 y 5) ya activa en 2 GB.
- **[Guion para presentar](docs/02-ultra-lite/guia-presentacion.md)** — 10-12 minutos, comandos y respuestas para el profesor.

## Acceso rápido

| URL | Qué sirve |
|---|---|
| http://172.20.212.49/ | Web (nginx) |
| http://172.20.212.49/api/products/cheapest | Catálogo desde caché |
| http://172.20.212.49/api/healthz | Salud de la API |

Desde PowerShell:

```powershell
wsl -d Ubuntu -u root -e bash -lc 'export KUBECONFIG=/etc/rancher/k3s/k3s.yaml; kubectl get pods -A'
```

Dentro de WSL:

```bash
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
kubectl get pods -A
kubectl -n store logs deploy/worker
make validate      # comprueba kustomize, scripts y sintaxis
make status        # estado del cluster y salud HTTP
```

> Docker Desktop debe permanecer **detenido**: su mount 9p `/Docker/host` rompe
> el kubelet. Las imágenes ya están importadas en containerd, así que no hace
> falta Docker para arrancar.

## Estructura del workspace

```text
kubernetes/
├── README.md                  # este archivo
├── docs/                      # TODA la documentación, ordenada por propósito
│   ├── README.md              # índice
│   ├── 01-plan/               # plan original, guías y checklist
│   ├── 02-ultra-lite/         # perfil corrido, acta de pruebas y GitOps lite
│   └── 03-referencia/         # perfiles mayores, SLO, backup, chaos y runbooks
├── .github/workflows/         # CI y build de imágenes (en GitHub y en el repo raíz)
├── clusters/ultra-lite/       # Flux mínimo instalado y reconcilando desde GitHub
├── application/  worker/  web/    # código de los 3 servicios
├── deploy/
│   ├── base/                  # manifiestos usados por el perfil lite
│   ├── ultra-lite/            # parches de RAM, réplicas, imágenes e ingress
│   └── ultra-lite/data/       # MariaDB, MongoDB, Redis, Sentinel, RabbitMQ, seed
├── scripts/                   # k3s-ultra-lite.sh y ultra-lite-images.sh
├── .ultra-lite-images/        # imágenes .tar locales (necesarias para reinstalar)
└── Makefile                   # solo comandos del perfil lite
```

## Qué se eliminó y por qué

Se borraron los artefactos de la plataforma completa que no intervienen en este
perfil: `infra/` (Terraform y cachés de proveedores), `clusters/` (Flux),
`deploy/platform/`, `deploy/overlays/` y `.github/`. Quedan documentados en
`docs/01-plan/` como referencia del plan original, no como archivos ejecutables.

## Estado

Nodo `jhernandez` `Ready`, todos los pods `Running`/`Completed`, cinco colas a 0
y ~451 MiB libres (541 MiB antes de instalar Flux). GitHub Actions y Flux lite ya
están activos; lo que quedó **N/A por RAM**: Terraform, MetalLB, LGTM/OTel,
Wazuh, TLS, KEDA, drenaje de nodo, quórum 2/3 y SLO 99.9%.
