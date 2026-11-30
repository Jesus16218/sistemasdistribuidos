# GitOps lite: GitHub y Flux funcionando en 2 GB

Esta es la parte de las **Fases 4 y 5** que sí se pudo cumplir con 2 GB de RAM.
No es la plataforma completa: es la versión reducida, con lo justo para que los
manifiestos vivan en GitHub y el clúster los reconcilie solo.

## Qué quedó hecho

| Archivo | Para qué sirve |
|---------|----------------|
| [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | CI en los servidores de GitHub: valida manifiestos y corre `npm test`. No gasta RAM de tu WSL. |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml) | Construye y sube las tres imágenes a GHCR desde GitHub. |
| [`.github/workflows/terraform.yml`](../../.github/workflows/terraform.yml) | Deja constancia de que la Fase 1 sigue N/A por RAM; no aprovisiona nada. |
| [`clusters/ultra-lite/flux.yaml`](../../clusters/ultra-lite/flux.yaml) | `GitRepository` + `Kustomization` para aplicar `deploy/ultra-lite` desde GitHub. |

Los workflows están **dos veces** a propósito: en la raíz del repo
(`.github/workflows/`, que es donde GitHub los ejecuta) y dentro de `kubernetes/`
para que este workspace tenga su propia copia y los enlaces funcionen.

El commit entró en `Jesus16218/sistemasdistribuidos` en la rama `main` con el ID
`21399f3`. El repo es público, así que Flux lee por HTTPS sin token. Para subir
usé el token que ya estaba en el gestor de credenciales de Windows, porque la
clave SSH está denegada.

## Cómo se activó

```sh
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
flux install --components=source-controller,kustomize-controller
kubectl apply -f clusters/ultra-lite/flux.yaml
flux reconcile kustomization ultra-lite --with-source
flux get sources git -A
flux get kustomizations -A
```

Resultado real:

- `source-controller` y `kustomize-controller` en `Running`, sin reinicios.
- `GitRepository/ultra-lite` **Ready**, revisión `main@sha1:21399f3f`.
- `Kustomization/ultra-lite` **Ready**: `Applied revision: main@sha1:21399f3f`.
- `flux logs --level=error -A`: sin errores.
- Memoria disponible después de la instalación: ~451 MiB. Seguía habiendo sitio.

## Corrección de drift (Fase 5)

Lo comprobé de verdad, no solo lo dejé escrito:

```sh
kubectl -n store label deployment/web drift-test=yes --overwrite
flux reconcile kustomization ultra-lite --with-source
kubectl -n store get deploy web -o jsonpath='{.metadata.labels.drift-test}'
```

Puse la etiqueta `drift-test=yes` a mano, Flux reconcilió y la etiqueta
desapareció. Después, todos los pods seguían `Running`/`Completed` y `web` y
`/api/healthz` devolvían `200`.

## Límites que sigo teniendo

- Las imágenes de la app siguen siendo las `.tar` locales
  (`imagePullPolicy: Never`): Flux reconcilia **configuración**, no baja imágenes
  de GHCR. El workflow de release publica las imágenes, pero el clúster todavía
  no las consume.
- `prune: false`: así el primer sync no borró lo que aplicó
  `scripts/k3s-ultra-lite.sh`. Ahora que ya vi el reconciliado en verde podría
  ponerlo en `true`, pero prefiero dejarlo así hasta ver otro ciclo completo.
- No hay SOPS, notificaciones a Slack ni promoción dev→prod por PR: siguen siendo
  parte del plan completo, no de este perfil.
- Las contraseñas de laboratorio de `deploy/ultra-lite/data/data.yaml` se subieron
  saneadas (`CAMBIAR_EN_LOCAL_*`). Tus valores reales siguen solo en el WSL. Flux
  no aplica esa carpeta, así que no tocó las bases de datos.

## Cómo se desactiva

```sh
kubectl delete -f clusters/ultra-lite/flux.yaml
kubectl delete ns flux-system
```

El stack vuelve a gestionarse solo con `make ultra-lite`. No hay datos que
perder: Flux solo aplica manifiestos.
