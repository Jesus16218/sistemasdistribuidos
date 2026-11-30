# GitOps lite: la parte de GitHub preparada para 2 GB

Aquí explico **qué dejé listo**, **qué falta** y **por qué no está activo todavía**.
No cambia nada del stack que ya funciona: web, api, worker y las bases siguen
exactamente como están.

## Qué se preparó

| Archivo | Para qué sirve |
|---------|----------------|
| [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) | CI en los servidores de GitHub: valida manifiestos y corre las pruebas. No gasta RAM de tu WSL. |
| [`.github/workflows/release.yml`](../../.github/workflows/release.yml) | Construye y sube las tres imágenes a GHCR desde GitHub. Tampoco gasta RAM local. |
| [`.github/workflows/terraform.yml`](../../.github/workflows/terraform.yml) | Solo avisa de que la Fase 1 sigue N/A por RAM. No aprovisiona nada. |
| [`clusters/ultra-lite/flux.yaml`](../../clusters/ultra-lite/flux.yaml) | `GitRepository` + `Kustomization` mínimos para que Flux aplique `deploy/ultra-lite` desde GitHub. |

Esto cubre las **Fases 4 y 5 del plan en su versión reducida**: GitHub hace CI y
build fuera de tu máquina, y Flux se encargaría de reconciliar los manifiestos.
Las fases 6, 7 y 8 siguen N/A por RAM.

## Qué falta para que funcione de verdad

1. **Acceso a GitHub para subir estos archivos.** La clave SSH está denegada
   (`Permission denied (publickey)`) y no hay `gh` CLI. El repo es público, así
   que Flux podrá leerlo por HTTPS sin token, pero para hacer `push` necesitas
   configurar un token o un SSH key.
2. **Instalar Flux en el cluster.** Ahora no hay `flux-system` ni flux CLI.
   Con 477 MiB libres cabe una instalación mínima, conviene vigilar la memoria.
3. **Decidir la ruta del repo.** Los archivos asumen que esta carpeta se sube
   como `kubernetes/` dentro de `Jesus16218/sistemasdistribuidos`. Si la subes
   a la raíz, cambia `path` en `flux.yaml` a `./deploy/ultra-lite`.

## Cómo se activaría

Después de subir los archivos a GitHub, desde WSL:

```sh
curl -s https://fluxcd.io/install.sh | sudo bash
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
flux install --components=source-controller,kustomize-controller
kubectl apply -f clusters/ultra-lite/flux.yaml
flux get sources git -A
flux get kustomizations -A
```

Punto importante: las imágenes siguen siendo las `.tar` locales
(`imagePullPolicy: Never`). Flux puede reconciliar **configuración**, pero no
descargará imágenes de GHCR mientras el manifiesto diga `Never`. Si algún día
quieres que reconstruya pods desde GHCR, cambia esa política a `IfNotPresent`
y comprueba antes que el pull funciona.

Dejé `prune: false` a propósito: así el primer `sync` no borra los recursos que
aplicó `scripts/k3s-ultra-lite.sh`. Cuando veas el primer reconciliado en verde,
puedes ponerlo en `true`.

## Cómo se desactiva

```sh
kubectl delete -f clusters/ultra-lite/flux.yaml
kubectl delete ns flux-system
```

El stack vuelve a gestionarse solo con `make ultra-lite`. No hay datos que
perder: Flux solo aplica manifiestos, no toca las bases de datos.

## Estado honesto

Esto **está preparado, no ejecutado**. El acta de pruebas sigue marcando Fase 5
como N/A porque se escribió antes de crear estos archivos y porque, sin push ni
Flux instalado, hoy no hay GitOps funcionando. Cuando lo actives, actualiza el
acta con el resultado real.
