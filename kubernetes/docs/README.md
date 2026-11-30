# Índice de documentación

Aquí están todos los `.md` del proyecto, agrupados por **para qué sirven**.
No hace falta leerlos todos: sigue el orden de la sección «Por dónde empezar».

## Por dónde empezar

1. **[README.md](../README.md)** — qué es este workspace, cómo acceder al stack y qué se borró.
2. **[02-ultra-lite/ultra-lite-2gb.md](02-ultra-lite/ultra-lite-2gb.md)** — **la respuesta a por qué solo corre en 2 GB**: RAM, adaptaciones y límites.
3. **[02-ultra-lite/acta-pruebas-ultra-lite.md](02-ultra-lite/acta-pruebas-ultra-lite.md)** — las 14 pruebas ejecutadas con resultados reales.
4. **[01-plan/MIGRATION-ES.md](01-plan/MIGRATION-ES.md)** — la guía en español del plan completo y qué fases no se pudieron hacer.

## 01-plan/ — el plan original (por qué no se pudo ejecutar aquí)

| Archivo | Qué contiene | Cuándo leerlo |
|---|---|---|
| [PLATFORM-MIGRATION-PLAN.md](01-plan/PLATFORM-MIGRATION-PLAN.md) | Copia local del plan que escribiste: 3 nodos, Terraform, Flux, LGTM, Wazuh, HA. Sus enlaces relativos apuntan al repo Compose original. | Cuando quieras ver el objetivo inicial. |
| [MIGRATION-ES.md](01-plan/MIGRATION-ES.md) | Explicación en español de cada fase del plan, requisitos previos y tabla de implementación. | **Lectura principal** para entender el plan y las adaptaciones. |
| [MIGRATION.md](01-plan/MIGRATION.md) | El mismo contenido en inglés. | Solo si necesitas comparar con el original en inglés. |
| [MIGRATION-CHECKLIST.md](01-plan/MIGRATION-CHECKLIST.md) | Una línea por casilla (P0.1 … P8.5) con su estado. | Para saber qué quedó verificado, qué es N/A y qué sigue pendiente. |

> Nota: las rutas de infraestructura que mencionan estos documentos (`infra/`,
> `clusters/`, `deploy/platform/`, `deploy/overlays/`, `.github/`) se eliminaron
> del workspace. Son descripción del plan, no archivos para ejecutar en 2 GB.

## 02-ultra-lite/ — lo que sí está corriendo

| Archivo | Qué contiene | Cuándo leerlo |
|---|---|---|
| [ultra-lite-2gb.md](02-ultra-lite/ultra-lite-2gb.md) | Perfil real: `.wslconfig`, presupuesto de memoria por pod, instalación, verificación y troubleshooting. | **Primero**. Explica por qué 2 GB y qué se recortó. |
| [acta-pruebas-ultra-lite.md](02-ultra-lite/acta-pruebas-ultra-lite.md) | 14 pruebas en primera persona: hipótesis, comandos, resultado real y veredicto. | Cuando te pidan evidencia de que funciona. |
| [gitops-lite.md](02-ultra-lite/gitops-lite.md) | La parte de GitHub (Fases 4 y 5) que sí se activó en 2 GB: workflows, Flux mínimo, drift corregido y límites. | **Nuevo**: cuando te pidan explicar GitOps sin pasar de RAM. |
| [guia-presentacion.md](02-ultra-lite/guia-presentacion.md) | Guion de 10-12 minutos con comandos en vivo, respuestas a preguntas y qué decir de cada fase. | **Mañana**: ábrela y lee; no hace falta memorizar. |

## 03-referencia/ — procedimientos del plan completo (no ejecutados aquí)

| Archivo | Qué contiene | Estado en ultra-lite |
|---|---|---|
| [dev-lite-profile.md](03-referencia/dev-lite-profile.md) | Perfil intermedio de 1 VM / 8 GB. | N/A ahora; es el siguiente escalón si consigues más RAM. |
| [chaos-kubernetes.md](03-referencia/chaos-kubernetes.md) | Experimentos de resiliencia del `resilience-lab` portados a Kubernetes. | Pod-kill sí se probó; drenaje/quórum son N/A. |
| [slo.md](03-referencia/slo.md) | Definición de SLO y alertas burn-rate. | N/A: sin LGTM ni 99.9%. |
| [backup-restore.md](03-referencia/backup-restore.md) | Procedimientos de backup/restore con RTO/RPO propuestos. | Solo se hizo el vuelco lógico; falta el restore drill. |
| [secrets-and-access.md](03-referencia/secrets-and-access.md) | Cómo se suponía que se manejarían secretos, SOPS y accesos. | Referencia; aquí se usan Secrets locales de laboratorio. |
| [runbooks/deploy.md](03-referencia/runbooks/deploy.md) | Cutover Compose → K3s con pesos DNS. | N/A. |
| [runbooks/rollback.md](03-referencia/runbooks/rollback.md) | Cómo revertir un despliegue/Flux. | Parcial: Flux lite sí corre; el rollback completo del plan sigue N/A. |
| [runbooks/node-loss.md](03-referencia/runbooks/node-loss.md) | Pérdida de nodo y recuperación. | N/A (1 nodo). |
| [runbooks/queue-backlog.md](03-referencia/runbooks/queue-backlog.md) | Cola acumulada y DLQ. | Parcial: las colas se verificaron a 0. |
| [runbooks/security-incident.md](03-referencia/runbooks/security-incident.md) | Respuesta a incidentes de seguridad. | Referencia; sin Wazuh desplegado. |

## READMEs junto al código

Estos no están en `docs/` porque explican la carpeta en la que viven:

- [../deploy/README.md](../deploy/README.md) — qué manifiestos apply el perfil lite.
- [../application/README.md](../application/README.md) — la API.
- [../worker/README.md](../worker/README.md) — el consumidor de colas.
- [../web/README.md](../web/README.md) — nginx y los sitios estáticos.

## Carpetas nuevas para GitHub (ya activas)

- [../.github/workflows/ci.yml](../.github/workflows/ci.yml) — validación y pruebas en GitHub.
- [../.github/workflows/release.yml](../.github/workflows/release.yml) — build de imágenes en GitHub.
- [../.github/workflows/terraform.yml](../.github/workflows/terraform.yml) — aviso de que la Fase 1 sigue N/A.
- [../clusters/ultra-lite/flux.yaml](../clusters/ultra-lite/flux.yaml) — manifiestos mínimos de Flux.

El push está hecho (`21399f3` en `main`) y Flux reconcilia desde GitHub. Los
pasos y el estado real están en [gitops-lite.md](02-ultra-lite/gitops-lite.md).

## Regla mnemotécnica

- **`01-plan`** = lo que querías hacer.
- **`02-ultra-lite`** = lo que hiciste y cómo lo demostraste.
- **`03-referencia`** = lo que quedó pendiente o es N/A por RAM.
