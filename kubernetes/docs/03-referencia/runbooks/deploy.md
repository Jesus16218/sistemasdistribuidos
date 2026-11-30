# Runbook: despliegue y cambio de tráfico

**Para quién:** tú, que vas a desplegar. **Estado:** es un procedimiento escrito; quien preparó esta documentación no lo ha ejecutado ni verificado. Piénsalo como la guía del plan completo (Flux, HA, Wazuh y DNS): si ahora mismo estás en el perfil ultra-lite, léelo como referencia, no como el estado de tu clúster. Los comandos son ejemplos con marcadores de posición: cambia `<env>` (`dev` o `prod`) y `<ks>` por el nombre de una Kustomization que veas en `flux get kustomizations -A`.

## Antes de empezar

- El clúster ya está aplicado con Terraform, Flux está sano y las imágenes de GHCR están subidas y firmadas.
- Los nombres DNS reales, el rango de MetalLB y el emisor de TLS ya están configurados (por fuera de este repositorio).
- Para `dev` se usa el perfil reducido de 8 GB; no arranques todos los stacks a la vez. En `dev-lite` la Fase 6 está suspendida: omite los comandos contra `observability` y consulta [../dev-lite-profile.md](../dev-lite-profile.md).
- Ten listo un camino de vuelta: [rollback.md](./rollback.md) y un entorno Compose accesible para volver atrás en DNS.
- Este runbook no lanza ninguna batería de pruebas; tú haces la validación por tu cuenta.

## 1. Comprobación previa (solo lectura)

```sh
kubectl get nodes -o wide
flux get sources git -A
flux get kustomizations -A
kubectl -n flux-system get gitrepositories,helmrepositories -o wide
```

Lo normal es ver todos los nodos `Ready`, la fuente de Flux con `Ready=True` y todas las Kustomizations con `Ready=True`. Si alguna Kustomization está parada, arregla eso primero; no muevas el tráfico todavía.

```sh
flux diff kustomization <ks> -n flux-system --path ./clusters/<env>
```

Lo esperado es que no haya cambios inesperados. Si hiciste algún `kubectl` a mano, reviértelo en Git, no lo parchees en directo.

## 2. Reconcilia en orden de dependencias

Flux ya lleva el orden gracias a `dependsOn` en `clusters/<env>/` (operadores → datos → colas → aplicaciones → configuración de observabilidad). Primero actualiza la fuente y luego lanza la Kustomization de nivel superior:

```sh
flux reconcile source git flux-system --with-source
flux reconcile kustomization <ks> -n flux-system --with-source
flux get kustomizations -A
```

Vigila los despliegues (de uno en uno para ver bien el estado):

```sh
for d in web api worker; do kubectl -n store rollout status deploy/$d --timeout=5m; done
kubectl -n store-data get pods,pvc -o wide
kubectl -n observability get pods -o wide
kubectl -n security get pods -o wide
kubectl get networkpolicies -A
```

Señales de que va bien: nada de `CrashLoopBackOff`, `Pending` ni `ImagePullBackOff`; todos los PVC `Bound`; las NetworkPolicies presentes; y las colas quórum y la DLQ de RabbitMQ declaradas desde `deploy/platform/rabbitmq/`.

## 3. Comprueba que la aplicación está lista

```sh
curl -fsS https://store.<env>.example.com/healthz
curl -fsS https://store.<env>.example.com/readyz
kubectl -n store logs deploy/api --tail=100
```

Sustituye el host por `store.dev.example.com` o `store.example.com`. Lo esperado: `/healthz` devuelve 200 y `/readyz` también 200 en cuanto DB/Redis/RabbitMQ estén accesibles, y sin errores de conexión repetidos en los logs. Si `/readyz` falla, para el cambio de tráfico aquí.

## 4. Cambio de tráfico por DNS, por pasos (manual y externo)

1. Mantén Compose y K3s corriendo a la vez, en hosts/IP distintos.
2. En el proveedor de DNS, cambia los registros ponderados del host elegido por pasos, p. ej. **5% → 25% → 50% → 100%** hacia la VIP de MetalLB/Ingress; deja el resto del tráfico en la VIP de Compose. Espera y observa entre cada paso.
3. Tras cada paso, comprueba desde fuera del clúster:

```sh
dig +short store.<env>.example.com
curl -fsS -o /dev/null -w '%{http_code} %{time_total}\n' https://store.<env>.example.com/
kubectl -n observability get pods -l app=grafana -o wide
```

Lo esperado: poca tasa de errores, p95 por debajo del objetivo de [../slo.md](../slo.md) y ninguna alerta de burn-rate disparada. Vigila también la cola con [queue-backlog.md](./queue-backlog.md).

4. Cuando llegues al 100%, deja que se asiente durante el periodo acordado. Solo entonces retira HAProxy/Keepalived del camino de producción (P8.5): para los contenedores antiguos en el host de Compose a mano, dejando Compose disponible para desarrollo local.

## 5. Cuándo escalar

- Si salta cualquier alerta de burn-rate, sube el 5xx, falla `/readyz` o crece la DLQ: deja de subir el peso en DNS y sigue [rollback.md](./rollback.md).
- Si Flux falla al reconciliar: recoge `flux get kustomizations -A` y `kubectl -n flux-system logs deploy/kustomize-controller --tail=200`, y avisa de inmediato al responsable de plataforma. No edites a mano objetos gestionados por Flux.
- Si sospechas una intrusión en cualquier momento: para el cambio y sigue [security-incident.md](./security-incident.md); la seguridad va primero.

## 6. Verificación de la recuperación

- `flux get kustomizations -A` → todo `Ready=True` y la última revisión aplicada coincide con Git.
- `for d in web api worker; do kubectl -n store rollout status deploy/$d; done` → termina bien.
- `/healthz` y `/readyz` devuelven 200 desde fuera del clúster.
- DNS devuelve el peso de la VIP previsto y los SLO de error/latencia se mantienen durante el periodo de observación.
- Anota en el registro de cambios el SHA y la revisión que usaste para el despliegue.
