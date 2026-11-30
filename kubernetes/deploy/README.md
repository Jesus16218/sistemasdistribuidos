# Manifiestos del perfil ultra-lite

Este directorio solo contiene lo que usa el stack de 2 GB que está corriendo:

```text
deploy/
├── base/                       # Deployments, Services, Ingress, HPA, PDB y NetworkPolicies
│                               # de web, api y worker
└── ultra-lite/                 # parches sobre base/: réplicas, recursos, imágenes locales,
                                # ingress y ConfigMaps sin OTel
    └── data/                   # MariaDB, MongoDB, Redis + Sentinel, RabbitMQ y Job de seed
```

No hay overlays `dev`/`prod` ni directorio `platform/`: la implementación de la
plataforma completa (Terraform, Flux, operadores, MetalLB, LGTM, Wazuh) se
eliminó de este workspace porque no cabe en 2 GB y no interviene en el perfil
lite. El plan original se conserva en `../docs/01-plan/PLATFORM-MIGRATION-PLAN.md` y la
explicación de las adaptaciones en `../docs/02-ultra-lite/ultra-lite-2gb.md`.

Para desplegar o reconciliar:

```bash
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
bash scripts/k3s-ultra-lite.sh
```

El script aplica `deploy/ultra-lite` y `deploy/ultra-lite/data` con Kustomize e
importa las imágenes de `.ultra-lite-images/` si faltan en containerd. Es
idempotente: se puede volver a ejecutar sin borrar datos.
