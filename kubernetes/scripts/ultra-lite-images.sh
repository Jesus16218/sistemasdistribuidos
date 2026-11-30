#!/usr/bin/env bash
# Construye (o reutiliza) las 3 imágenes del stack y las guarda como .tar en
# .ultra-lite-images/. No necesita K3s: la importación la hace después
# scripts/k3s-ultra-lite.sh. Se ejecuta con Docker Desktop arrancado.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TAG="${ULTRA_LITE_IMAGE_TAG:-ultra-lite}"
REBUILD="${1:-}"
CACHE_DIR="$ROOT/.ultra-lite-images"

if ! docker info >/dev/null 2>&1; then
  echo "ERROR: Docker no está disponible." >&2
  echo "Inicia Docker Desktop, ejecuta este script y vuelve a detenerlo antes de" >&2
  echo "arrancar K3s (su mount 9p rompe kubelet en WSL2)." >&2
  exit 1
fi

mkdir -p "$CACHE_DIR"

build_or_pull() {
  local name="$1" dir="$2" image="store-${1}:${TAG}"
  local remote="ghcr.io/jesus16218/sistemasdistribuidos/${name}:dev"

  if [[ "$REBUILD" != "--rebuild" ]] && docker image inspect "$image" >/dev/null 2>&1; then
    echo "==> $image ya existe en Docker; se reutiliza"
    return
  fi

  echo "==> Intentando descargar $remote (requiere 'docker login ghcr.io')..."
  if docker pull "$remote" >/dev/null 2>&1; then
    docker tag "$remote" "$image"
    echo "==> $image obtenida de GHCR"
    return
  fi

  echo "==> GHCR no accesible; construyendo $image desde $dir/"
  docker build -t "$image" "$dir"
}

for spec in "web:web" "api:application" "worker:worker"; do
  name="${spec%%:*}"
  dir="${spec#*:}"
  build_or_pull "$name" "$dir"
done

echo "==> Guardando imágenes en $CACHE_DIR para importarlas en K3s..."
for name in web api worker; do
  image="store-${name}:${TAG}"
  docker save "$image" -o "$CACHE_DIR/${name}.tar"
  echo "    $image -> ${name}.tar"
done

echo
echo "Imágenes listas. Ahora DETÉN Docker Desktop en Windows y ejecuta:"
echo "  make ultra-lite"
