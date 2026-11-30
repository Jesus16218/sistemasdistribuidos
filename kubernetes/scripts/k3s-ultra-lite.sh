#!/usr/bin/env bash
# Perfil ultra-lite: K3s directo en WSL con ~2 GB de RAM.
# Sin Terraform, libvirt, Longhorn, Flux, Wazuh ni OpenTelemetry.
# Mantiene: Ingress/HPA/PDB/probes, MariaDB, MongoDB (rs0), Redis + Sentinel,
# RabbitMQ con DLQ, API, web y worker. Las imágenes se construyen en local.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
IMAGE_CACHE="$ROOT/.ultra-lite-images"

NONINTERACTIVE="${ULTRA_LITE_NONINTERACTIVE:-0}"
if [[ $EUID -eq 0 ]]; then
  # Modo automático: root ejecuta directamente, sin pedir contraseña.
  sudo() { "$@"; }
  if [[ "$NONINTERACTIVE" != 1 ]]; then
    echo "Ejecuta como usuario normal (sudo se pide cuando haga falta)." >&2
    exit 1
  fi
fi

echo "[0/9] Verificando systemd en WSL..."
if ! grep -q '^systemd=true' /etc/wsl.conf 2>/dev/null; then
  if grep -q '^\[boot\]' /etc/wsl.conf 2>/dev/null; then
    sudo sed -i '/^\[boot\]/a systemd=true' /etc/wsl.conf
  else
    printf '\n[boot]\nsystemd=true\n' | sudo tee -a /etc/wsl.conf >/dev/null
  fi
  echo "Añadido systemd=true a /etc/wsl.conf."
  echo "En PowerShell: wsl --shutdown, vuelve a abrir Ubuntu y repite este script."
  exit 0
fi

if [[ ! -d /run/systemd/system ]]; then
  echo "systemd todavía no está activo en esta sesión WSL." >&2
  echo "En PowerShell ejecuta 'wsl --shutdown', abre Ubuntu de nuevo y repite." >&2
  exit 1
fi

available_mb=$(awk '/MemAvailable/ {print int($2/1024)}' /proc/meminfo)
echo "    RAM disponible en WSL: ${available_mb} MiB (se recomiendan >= 1200)"
if (( available_mb < 1200 )); then
  echo "    AVISO: poca RAM libre. Cierra VS Code / Docker Desktop antes de continuar." >&2
fi

# pedir la contraseña una vez, antes de que el instalador de K3s use sudo
if [[ $EUID -ne 0 ]] && ! sudo -v; then
  echo "ERROR: sudo necesita contraseña. Ejecuta este script desde una terminal" >&2
  echo "interactiva de WSL (no desde un shell remoto o background)." >&2
  exit 1
fi

# Docker Desktop monta /Docker/host con un espacio sin escapar en /proc/mounts.
# El parser de kubelet espera 6 campos y K3s entra en CrashLoop con:
#   "system validation failed - wrong number of fields (expected 6, got 7)"
bad_mounts=$(awk 'NF!=6 {print $2}' /proc/mounts || true)
if [[ -n "$bad_mounts" ]]; then
  echo "    Desmontando montajes 9p de Docker Desktop que rompen kubelet:"
  for mp in $bad_mounts; do
    echo "      $mp"
    sudo umount "$mp" 2>/dev/null || true
  done
  sudo systemctl restart k3s 2>/dev/null || true
fi

echo "[1/9] Instalando/arrancando K3s directo en WSL..."
# gateway-api-crd no se usa en este perfil: evitar su Job de helm es un ahorro extra.
K3S_CONFIG=/etc/rancher/k3s/config.yaml
config_changed=no
if ! sudo grep -q 'gateway-api-crd' "$K3S_CONFIG" 2>/dev/null; then
  sudo mkdir -p /etc/rancher/k3s
  printf 'disable:\n  - gateway-api-crd\n' | sudo tee "$K3S_CONFIG" >/dev/null
  config_changed=yes
fi

if ! command -v k3s >/dev/null 2>&1; then
  curl -sfL https://get.k3s.io | sh -s - server \
    --tls-san 127.0.0.1 \
    --write-kubeconfig-mode 644
fi
if [[ "$config_changed" == yes ]] && systemctl is-active --quiet k3s 2>/dev/null; then
  sudo systemctl restart k3s
fi
sudo systemctl enable --now k3s

export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
kubectl wait --for=condition=Ready node --all --timeout=5m

# Un arranque interrumpido deja el CRD de Helm en "Installing" y K3s muere
# esperando a que se establezca. Se borra y se reinicia para que se recrée.
if ! kubectl wait --for=condition=Established crd/helmcharts.helm.cattle.io \
    --timeout=15s >/dev/null 2>&1; then
  echo "    CRD helmcharts atascado: se borra y se reinicia K3s..."
  kubectl delete crd helmcharts.helm.cattle.io --wait=false >/dev/null 2>&1 || true
  sudo systemctl restart k3s
  kubectl wait --for=condition=Ready node --all --timeout=5m
  kubectl wait --for=condition=Established crd/helmcharts.helm.cattle.io --timeout=2m
fi

# flannel escribe subnet.env poco después de arrancar; hasta entonces los pods
# quedan en ContainerCreating con "failed to load flannel 'subnet.env' file".
echo "    Esperando a flannel..."
for i in $(seq 1 60); do
  [[ -s /run/flannel/subnet.env ]] && break
  sleep 2
done
if [[ ! -s /run/flannel/subnet.env ]]; then
  echo "ERROR: flannel no creó /run/flannel/subnet.env" >&2
  echo "Revisa: sudo journalctl -u k3s -n 50" >&2
  exit 1
fi

echo "[2/9] Importando imágenes locales (GHCR es privado en este perfil)..."
if sudo k3s ctr images ls | grep -q 'store-api:ultra-lite'; then
  echo "    store-*:ultra-lite ya están en containerd; se omiten."
  echo "    (para reconstruir: make ultra-lite-images-rebuild)"
else
  if [[ ! -f "$IMAGE_CACHE/api.tar" ]]; then
    echo "ERROR: faltan las imágenes en $IMAGE_CACHE/" >&2
    echo "Con Docker Desktop arrancado ejecuta: make ultra-lite-images" >&2
    echo "Luego detén Docker Desktop y vuelve a ejecutar este script." >&2
    exit 1
  fi
  for name in web api worker; do
    sudo k3s ctr images import "$IMAGE_CACHE/${name}.tar"
    echo "    ${name}.tar -> containerd OK"
  done
fi

echo "[3/9] local-path como StorageClass por defecto..."
# El addon de local-storage tarda en crear la StorageClass tras el arranque.
for i in $(seq 1 90); do
  kubectl get storageclass local-path >/dev/null 2>&1 && break
  sleep 2
done
if ! kubectl get storageclass local-path >/dev/null 2>&1; then
  echo "ERROR: la StorageClass local-path no apareció." >&2
  echo "Revisa: kubectl -n kube-system get pods" >&2
  exit 1
fi
kubectl patch storageclass local-path \
  -p '{"metadata":{"annotations":{"storageclass.kubernetes.io/is-default-class":"true"}}}'

echo "[4/9] Aplicando namespaces, secretos y capa de datos mínima..."
# Los Jobs son inmutables: se borran para que el script sea re-ejecutable.
kubectl -n store-data delete job mongo-init --ignore-not-found=true >/dev/null
kubectl apply -f deploy/ultra-lite/data/data.yaml
# El initContainer de Sentinel copia la ConfigMap una sola vez; recrear el pod
# garantiza que tome la configuración vigente tras un cambio.
kubectl -n store-data delete pod -l app.kubernetes.io/name=redis-sentinel \
  --ignore-not-found=true >/dev/null

echo "[5/9] Esperando datos..."
for deploy in mariadb mongodb redis redis-sentinel rabbitmq; do
  kubectl -n store-data rollout status "deploy/$deploy" --timeout=5m
done

echo "[6/9] Inicializando replica set y usuario de MongoDB..."
kubectl -n store-data wait --for=condition=complete job/mongo-init --timeout=5m

echo "[7/9] Aplicando web/api/worker + ingress + HPA/PDB..."
kubectl apply -k deploy/ultra-lite
# web-config se inyecta como variables de entorno: recrear el pod para tomarlo.
kubectl -n store delete pod -l app.kubernetes.io/name=web --ignore-not-found=true >/dev/null
for deploy in web api worker; do
  kubectl -n store rollout status "deploy/$deploy" --timeout=5m
done

echo "[8/9] Sembrando catálogo y reviews..."
kubectl -n store delete job store-seed --ignore-not-found=true >/dev/null
kubectl apply -f deploy/ultra-lite/data/seed-job.yaml
kubectl -n store wait --for=condition=complete job/store-seed --timeout=5m

echo "[9/9] Verificación..."
kubectl get nodes -o wide
kubectl -n store get deploy,pods,svc,ingress,hpa,pdb -o wide
kubectl -n store-data get deploy,pods,pvc -o wide
kubectl -n store get cm store-config -o jsonpath='{.data.MONGO_HOSTS}{"\n"}{.data.OTEL_ENABLED}{"\n"}'

echo
echo "Comprobación funcional rápida:"
echo "  export KUBECONFIG=/etc/rancher/k3s/k3s.yaml"
echo "  kubectl -n store port-forward svc/api 8080:8080 &"
echo "  curl -fsS http://127.0.0.1:8080/healthz"
echo "  curl -fsS http://127.0.0.1:8080/readyz"
echo "  curl -fsS http://127.0.0.1:8080/products/cheapest"
echo "  curl -fsS http://127.0.0.1/"
echo
echo "Para ver la cola:"
echo "  mq=\$(kubectl -n store-data get pods -o name | grep rabbitmq | head -1 | cut -d/ -f2)"
echo "  kubectl -n store-data exec \"\$mq\" -- rabbitmqctl list_queues name messages_ready"
echo
echo "LISTO. HA/quorum, VIP, drenaje de nodo, SLO 99.9%, Wazuh y LGTM: N/A en este perfil."
