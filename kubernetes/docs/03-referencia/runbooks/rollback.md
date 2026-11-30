# Runbook: vuelta atrás (rollback)

**Para quién:** tú, que tienes que volver a un estado anterior. **Estado:** es un procedimiento escrito; quien preparó esta documentación no lo ha ejecutado ni verificado. Está pensado para el plan completo (Flux, HA, Wazuh y DNS): si ahora estás en el perfil ultra-lite, léelo como referencia. Sustituye `<sha>`, `<branch>`, `<env>` y `<ks>` por valores reales. Normalmente la vuelta atrás es una operación en Git: Flux se encarga de devolver el clúster a ese estado.

## Guía para decidir

| Situación | Acción |
|-----------|--------|
| Configuración o manifiesto de la app malo | Revierte el commit en Git; Flux vuelve a reconciliar (sección 1) |
| Solo el tag de imagen está mal | Revierte el cambio del tag en la ruta GitOps (sección 2) |
| Cambio de Terraform/infraestructura | Revierte el commit de infra, haz `plan` y luego `apply` con aprobación (sección 3) |
| Problema de tráfico en el cambio de DNS | Devuelve los pesos a Compose (sección 4) |
| Datos corruptos | Restaura desde [../backup-restore.md](../backup-restore.md) como **último recurso** (sección 5) |
| Incidente de seguridad | Sigue primero [security-incident.md](./security-incident.md); manda por encima de la disponibilidad |

## 1. Vuelta atrás de app/configuración con Git + Flux

```sh
git log --oneline -10 -- clusters deploy
git revert --no-edit <sha>
git push origin <branch>
flux reconcile source git flux-system --with-source
flux reconcile kustomization <ks> -n flux-system --with-source
flux get kustomizations -A
```

Esperado: la revisión del GitRepository cambia, todas las Kustomizations vuelven a `Ready=True` y se aplican los manifiestos anteriores. Flux corrige sola cualquier desvío manual.

```sh
for d in web api worker; do kubectl -n store rollout status deploy/$d --timeout=5m; done
kubectl -n store get pods -o wide
```

## 2. Vuelta atrás solo de imagen

Busca el commit que cambió el tag de imagen en `clusters/<env>/` o `deploy/overlays/<env>/` y repite la sección 1 para ese commit. Otra opción es volver a lanzar la última release buena de `.github/workflows/release.yml` para que la ruta GitOps apunte al tag semver/`sha-<commit>` anterior. Aquí no cambian datos: no restaures bases de datos por un problema de imagen.

## 3. Vuelta atrás de infraestructura (necesita aprobación manual)

```sh
git log --oneline -10 -- infra/terraform
git revert --no-edit <sha>
git push origin <branch>
make plan ENV=<env>        # fase 1; o plan-platform para la fase 2
make apply ENV=<env>       # aprobación interactiva por una persona autorizada
kubectl get nodes -o wide
kubectl -n kube-system get pods -o wide
```

Esperado: **1** nodo `Ready` en `dev-lite` (**3** en el perfil HA/prod), pods de etcd sanos y Flux sigue reconciliando. Si hay que reemplazar un nodo, mira [node-loss.md](./node-loss.md). No mezcles una vuelta atrás de infra con una restauración de datos en la misma ventana de cambio.

## 4. Devolver el tráfico a Compose

1. Pon los pesos DNS de `store.dev.example.com` / `store.example.com` otra vez hacia la VIP de Compose (acción manual en el proveedor de DNS).
2. Confirma que el camino antiguo de HAProxy/Keepalived sigue corriendo en el host de Compose.
3. Verifícalo con:

```sh
dig +short store.<env>.example.com
curl -fsS -o /dev/null -w '%{http_code} %{time_total}\n' https://store.<env>.example.com/
kubectl -n store get pods -o wide
```

## 5. Vuelta atrás de datos (último recurso)

Solo si los datos están realmente corruptos y después de parar a quienes escriben:

```sh
kubectl -n store scale deploy/api --replicas=0
kubectl -n store scale deploy/worker --replicas=0
```

Luego sigue el procedimiento de restauración que toque en [../backup-restore.md](../backup-restore.md) (definiciones de MariaDB, MongoDB y RabbitMQ). Después, comprueba la salud del clúster y solo entonces vuelve a subir los Deployments:

```sh
kubectl -n store scale deploy/api --replicas=<n>
kubectl -n store scale deploy/worker --replicas=<n>
for d in web api worker; do kubectl -n store rollout status deploy/$d --timeout=5m; done
```

Usa 1 réplica en el perfil dev sobre un host de 8 GB salvo que hayas confirmado capacidad.

## 6. Cuándo escalar

- Si Flux sigue parado tras el revert: recoge `flux get kustomizations -A` y `kubectl -n flux-system logs deploy/kustomize-controller --tail=200`, y avisa de inmediato al responsable de plataforma. No fuerces los cambios a mano.
- Si la vuelta atrás falla dos veces seguidas: congela nuevos despliegues, lleva todo el tráfico a Compose y abre un incidente antes de volver a intentarlo.
- Si la causa fue una imagen o un secreto comprometido, pasa a [security-incident.md](./security-incident.md) en lugar de hacer un revert normal.

## 7. Comprobación final de la recuperación

- `flux get kustomizations -A` → todo `Ready=True` en la revisión revertida.
- `/healthz` y `/readyz` devuelven 200 a través del Ingress activo.
- La profundidad de la cola y la DLQ vuelven a su línea base; mira [queue-backlog.md](./queue-backlog.md).
- La tasa de errores y el p95 cumplen [../slo.md](../slo.md); no hay alertas de burn-rate disparadas.
- DNS apunta al entorno previsto y el registro de cambios anota el SHA del revert.
