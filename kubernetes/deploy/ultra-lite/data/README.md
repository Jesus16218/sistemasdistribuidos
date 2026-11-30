# Datos del perfil ultra-lite

`data.yaml` crea los Secret con contraseñas de **laboratorio** (`rootpass` /
`storepass`). En la copia que se sube a GitHub esos valores aparecen como
`CAMBIAR_EN_LOCAL_ROOT` y `CAMBIAR_EN_LOCAL_APP`: así nadie publica credenciales
en un repo público.

En tu WSL los valores reales siguen intactos en este mismo archivo, que es el
que usa `scripts/k3s-ultra-lite.sh` y `make ultra-lite`. No lo reemplaces por la
versión de GitHub.

Flux no aplica esta carpeta: su `Kustomization` apunta a `deploy/ultra-lite`,
cuyo `kustomization.yaml` solo incluye `../base` y los parches de apps, HPA, PDB
e Ingress. Por eso el reconciliado no toca MariaDB, MongoDB, Redis ni RabbitMQ.
