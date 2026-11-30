# Runbook: incidente de seguridad

**Para quién:** tú, que estás al mando, y el responsable de seguridad. **Estado:** es solo un procedimiento; quien preparó esta documentación no lo ha ejecutado ni verificado. Va antes que los trabajos de disponibilidad en [deploy.md](./deploy.md) y [rollback.md](./rollback.md). Sustituye `<pod>`, `<user>` y `<env>` por valores reales. Está pensado para el plan completo (Flux, HA, Wazuh y DNS); si ahora estás en el perfil ultra-lite, tómalo como referencia.

## 1. Detecta y declara el incidente

Disparadores: alerta de Wazuh (FIM, rootcheck, vulnerabilidad, rootkit), alerta de Grafana, desvío en Flux, un digest de imagen inesperado o un patrón raro de autenticación/límite de tasa en la API.

```sh
kubectl -n security get pods -o wide
kubectl -n security logs deploy/wazuh-manager --tail=200
kubectl -n observability get pods -o wide
flux get kustomizations -A
kubectl get events -A --sort-by=.lastTimestamp | tail -50
```

Señales de un incidente real: alertas de Wazuh con contexto de host/pod, entradas en el log de auditoría, procesos o cambios de archivo inesperados, revisión de Flux que no coincide o un digest de imagen que no encaja con la release firmada.

Declara el incidente, nombra un responsable y empieza un registro de evidencias con marcas de tiempo. No borres pods ni logs antes de conservar las pruebas.

## 2. Contén (primero lo menos disruptivo)

1. **Revoca o rota credenciales**: sigue los pasos de rotación en [../secrets-and-access.md](../secrets-and-access.md). Si puede haberse filtrado una clave privada age, rota la clave y vuelve a cifrar todos los archivos SOPS.
2. **Bloquea rutas de red desde Git**, nunca con cambios en directo: añade o ajusta las NetworkPolicies en `deploy/base/networkpolicies.yaml` y luego reconcilia Flux:

   ```sh
   flux reconcile kustomization <ks> -n flux-system --with-source
   kubectl get networkpolicies -A
   ```

3. **Aísla una carga comprometida** solo si hace falta:

   ```sh
   kubectl -n store scale deploy/<workload> --replicas=0
   kubectl -n store get pods -o wide
   ```

   Esto provoca una caída; si hay tráfico real, pide la aprobación del responsable del incidente.

4. **Conserva las evidencias** antes de reiniciar cualquier cosa:

   ```sh
   kubectl -n store logs <pod> --all-containers=true --tail=1000 > evidence/<pod>.log
   kubectl -n security logs deploy/wazuh-manager --tail=1000 > evidence/wazuh.log
   kubectl cp store/<pod>:/app/log/app.log evidence/app.log
   kubectl -n store describe pod <pod> > evidence/<pod>.describe
   ```

   Guarda las evidencias fuera del clúster, con acceso restringido.

5. **Revisión de la cadena de suministro:** compara el digest de la imagen que está corriendo con la firma cosign generada por `.github/workflows/release.yml`, y comprueba que las políticas de Kyverno en `deploy/platform/security/` están exigiendo la verificación.

   ```sh
   kubectl -n store get deploy <workload> -o jsonpath='{.spec.template.spec.containers[0].image}'
   kubectl get clusterpolicies.admissionregistration.k8s.io -o wide
   ```

## 3. Escala

- Avisa de inmediato al responsable de seguridad y al de plataforma si hay FIM confirmado, rootkits, exposición de secretos o subidas no autorizadas al registro.
- Si el incidente implica exfiltración de datos de MariaDB/MongoDB/RabbitMQ, congela los despliegues y consulta [rollback.md](./rollback.md) y [../backup-restore.md](../backup-restore.md) antes de restaurar nada.
- Si fallaron las notificaciones de Wazuh/Grafana, da por hecho que hubo lagunas de detección y amplía a mano la ventana de investigación.
- Mantén la respuesta activa conservadora: no actives bloqueo automático en Wazuh durante el incidente sin aprobación, porque puede empeorar la caída.

## 4. Erradica y recupera

1. Quita la imagen/el contenedor malicioso desplegando un tag bueno y firmado a través de Git/Flux (mira [deploy.md](./deploy.md)); no edites manifiestos a mano.
2. Rota todos los secretos expuestos y confirma que ninguna credencial antigua funciona.
3. Parchea la dependencia o el nodo vulnerable y confirma que los hallazgos de kube-bench de `deploy/platform/security/` están corregidos.
4. Vuelve a la escala normal solo cuando el responsable de seguridad dé el visto bueno:

   ```sh
   kubectl -n store scale deploy/<workload> --replicas=<n>
   kubectl -n store rollout status deploy/<workload> --timeout=5m
   ```

## 5. Verificación de la recuperación

```sh
kubectl get nodes -o wide
kubectl get pods -A -o wide | grep -E 'Pending|CrashLoopBackOff' || true
flux get kustomizations -A
kubectl get networkpolicies -A
kubectl -n security logs deploy/wazuh-manager --tail=100
curl -fsS https://store.<env>.example.com/healthz
curl -fsS https://store.<env>.example.com/readyz
```

Lo esperado: no hay alertas raras de Wazuh para la carga afectada, todos los secretos están rotados, las imágenes coinciden con digests firmados, las políticas se están aplicando, las sondas devuelven 200 y no hay consumo de presupuesto de errores. Escribe un postmortem sin culpas con los tiempos de detección y recuperación; actualiza las reglas de Wazuh con cuidado a través de Git.
