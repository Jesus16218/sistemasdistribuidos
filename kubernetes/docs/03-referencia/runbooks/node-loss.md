# Runbook: pérdida de un nodo

**Para quién:** tú, que tienes que recuperar el clúster. **Estado:** es solo un procedimiento; quien preparó esta documentación no lo ha ejecutado ni verificado. Sustituye `<node>` y `<pod>` por los valores reales. Está pensado para el clúster K3s de 3 nodos con etcd embebido, dentro del plan completo (Flux, HA, Wazuh y DNS); si estás en el perfil ultra-lite, léelo como referencia, no como algo que vayas a ejecutar ahora mismo.

> **N/A en `dev-lite` (1 VM / 8 GB):** si pierdes el único nodo, pierdes el clúster; no hay quórum 2/3 ni forma de reubicar los pods. Mira [../dev-lite-profile.md](../dev-lite-profile.md).

## 1. Detecta y delimita el alcance

```sh
kubectl get nodes -o wide
kubectl describe node <node>
kubectl get pods -A -o wide --field-selector spec.nodeName=<node>
kubectl -n kube-system get pods -o wide
kubectl -n store-data get pods,pvc -o wide
flux get kustomizations -A
```

Señales de una pérdida real: el nodo `NotReady`, cargas de trabajo `Terminating` o atascadas y el pod de etcd de ese nodo caído. Perder un nodo no debería quitar el quórum de etcd (2/3) y los pods sin estado deberían reubicarse en el plazo habitual del scheduler.

## 2. Protege el clúster

```sh
kubectl cordon <node>
kubectl drain <node> --ignore-daemonsets --grace-period=60
```

Añade `--delete-emptydir-data` solo si aceptas perder los datos de emptyDir; no lo uses a ciegas en nodos que tengan pods de datos. Con el perfil dev, Longhorn es de réplica única: puede que los volúmenes del nodo perdido no estén disponibles automáticamente y haya que restaurarlos desde [../backup-restore.md](../backup-restore.md). No borres a la fuerza pods de datos hasta que sepas dónde viven sus PVC.

## 3. Comprueba el plano de control y la capa de datos

```sh
kubectl -n kube-system get pods -l component=etcd -o wide
kubectl -n kube-system logs etcd-<node> --tail=100
```

- **Un nodo perdido:** etcd sigue con quórum; no hay nada más que hacer aparte del drain y la reparación.
- **Dos o más nodos perdidos:** etcd pierde el quórum. Para de hacer cambios, no reinicies nodos uno por uno a ciegas y avisa de inmediato al responsable de plataforma para restaurar un snapshot de etcd. Esta documentación no intenta una restauración de etcd.

```sh
kubectl -n store-data exec <galera-pod> -- mariadb -e "SHOW STATUS LIKE 'wsrep_cluster_size';"
kubectl -n store-data exec <galera-pod> -- mariadb -e "SHOW STATUS LIKE 'wsrep_ready';"
```

Lo esperado: `wsrep_cluster_size` sigue en 2 o 3 tras perder un nodo en el perfil HA (en dev-lite es `1` y cualquier pérdida es caída total) y `wsrep_ready=ON`. Si Galera pierde el quórum, las escrituras deben fallar antes que acabar en split-brain; sigue las notas de recuperación de Galera en [../backup-restore.md](../backup-restore.md) antes de volver a habilitar tráfico.

```sh
kubectl -n store get pods -o wide
kubectl -n store rollout status deploy/api --timeout=5m
```

## 4. Repara o reemplaza el nodo

1. Arregla la VM (energía, red, disco o servicio de K3s) fuera de este repositorio, o vuelve a crearla con Terraform siguiendo `infra/terraform/modules/k3s-nodes`. Los cambios de Terraform requieren `make plan ENV=<env>` de la etapa 1 y un `make apply ENV=<env>` aprobado; nunca uses `terraform destroy` como paso de reparación.
2. Espera a que el nodo vuelva a unirse:

```sh
kubectl get nodes -o wide
kubectl -n kube-system get pods -o wide
kubectl -n kube-system logs etcd-<node> --tail=100
```

3. Cuando esté `Ready`, haz uncordon:

```sh
kubectl uncordon <node>
```

4. Flux debería devolver el estado deseado; si no:

```sh
flux reconcile kustomization <ks> -n flux-system --with-source
flux get kustomizations -A
```

## 5. Cuándo escalar

- Si pierdes más de un nodo, etcd no tiene quórum o Galera no está lista: avisa de inmediato a los responsables de plataforma y de datos; congela despliegues y cambios de DNS.
- Si una PVC sigue `Pending` tras volver el nodo: revisa los logs del controlador de almacenamiento y la UI de Longhorn; si el volumen no se puede recuperar, usa el procedimiento de restauración en `../backup-restore.md` con una decisión explícita de pérdida de datos.
- Si salta cualquier alerta de Wazuh/auditoría sobre el nodo perdido: sigue también [security-incident.md](./security-incident.md) si sospechas intrusión.

## 6. Verificación de la recuperación

```sh
kubectl get nodes -o wide                       # HA/prod: 3 Ready nodes; dev-lite: 1
kubectl get pods -A -o wide | grep -E 'Pending|CrashLoopBackOff|Terminating' || true
kubectl -n store-data get pods,pvc -o wide
for d in web api worker; do kubectl -n store rollout status deploy/$d --timeout=5m; done
curl -fsS https://store.<env>.example.com/healthz
curl -fsS https://store.<env>.example.com/readyz
flux get kustomizations -A
```

Lo esperado: todos los nodos `Ready`, ningún pod atascado, PVC `Bound`, sondas 200 y Flux `Ready=True`. Anota en el registro del incidente el nombre del nodo, cuánto duró la caída y cualquier decisión de pérdida de datos.
