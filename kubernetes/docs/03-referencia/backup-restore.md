# Procedimientos de backup y restauración

**Estado:** solo procedimientos, escritos con marcadores de posición. No hice
backups, no probé restauraciones ni medí RTO/RPO. Todos los tiempos de abajo
son **objetivos propuestos**, no resultados validados. Los comandos hay que
adaptarlos a los nombres reales de los CR de
los operadores, las credenciales y la storage class en
`deploy/platform/operators/`. En tu perfil ultra-lite de 2 GB nada de esto se
ejecutó: queda para cuando tengas más RAM.

## 0. Alcance y objetivos

| Componente | Clase de datos | Método de backup | Calendario propuesto | RPO propuesto | RTO propuesto |
|-----------|-----------|---------------|-------------------|--------------|--------------|
| MariaDB Galera (`store-data`) | Fuente de verdad del catálogo | `mariabackup` completo + binary logs | Completo diario 02:00 UTC, binlogs por hora | 1 h (24 h de línea base sin binlogs) | 60-120 min |
| MongoDB replica set (`store-data`) | Reviews / datos secundarios | `mongodump` + oplog | Dump diario, captura de oplog por hora | 1 h | 60-90 min |
| RabbitMQ (`store-data`) | Topología + mensajes en vuelo | Exportación de definiciones al cambiar/diaria; snapshots diarios del PVC de Longhorn | Diaria + al cambiar | 24 h para las definiciones; RPO de snapshot para mensajes | 30-60 min |
| Redis (`store-data`) | Caché prescindible | **Sin backup/restore** | Ninguno | n/a (se reconstruye) | Minutos hasta calentar |

Necesitas antes un bucket compatible con S3, `<backup-bucket>`, con
credenciales; un pod o herramienta de backup con `kubectl` y el CLI de `aws`; y
una ventana de mantenimiento documentada. Guarda al menos 7 copias diarias y
copias mensuales durante 3 meses. Cifra los backups en reposo. Nunca guardes
contraseñas en texto plano en scripts.

Antes de cualquier restauración: para los escritores
(`kubectl -n store scale deploy/api --replicas=0`,
`kubectl -n store scale deploy/worker --replicas=0`), avisa del incidente y
toma una última instantánea del estado roto para el análisis forense.

---

## 1. MariaDB Galera (mariabackup)

### 1.1 Backup completo en caliente

Usa un nodo sano. El usuario de backup es el que ya viene configurado para SST
de Galera en el stack de Compose (`mariabackup`); sustituye el marcador de
contraseña al ejecutar, usando un secret, no el historial de la shell.

```sh
kubectl -n store-data get pods -o wide       # elige un <galera-pod> sano
kubectl -n store-data exec <galera-pod> -- mariabackup --backup \
  --target-dir=/tmp/mariabackup \
  --user=mariabackup --password='<mariabackup-password>'

kubectl -n store-data cp <galera-pod>:/tmp/mariabackup ./mariabackup-$(date +%F)
tar -czf mariabackup-$(date +%F).tgz mariabackup-$(date +%F)
aws s3 cp mariabackup-$(date +%F).tgz s3://<backup-bucket>/mariadb/
```

Captura también los binary logs (o apóyate en la retención de binlogs del
operador) si apuntas a una restauración en un momento concreto:

```sh
kubectl -n store-data exec <galera-pod> -- mariadb -e "SHOW BINARY LOGS;"
```

### 1.2 Preparar la copia

Prepara siempre sobre una **copia** del backup, nunca sobre el directorio de
datos en uso:

```sh
tar -xzf mariabackup-<date>.tgz
mariabackup --prepare --target-dir=./mariabackup-<date>
```

### 1.3 Restauración y bootstrap de Galera

1. Para las escrituras y escala el StatefulSet/recurso del operador de Galera a
   cero. Primero confirma el nombre real del objeto:

   ```sh
   kubectl -n store-data get statefulsets,mysql,mariadbs -o wide
   kubectl -n store-data scale statefulset/<galera-statefulset> --replicas=0
   ```

2. Copia los datos ya preparados al PVC del nodo elegido (con un pod temporal
   que monte el mismo PVC) y arregla la propiedad:

   ```sh
   kubectl -n store-data exec <restore-pod> -- mariabackup --copy-back \
     --target-dir=/tmp/mariabackup-<date> --datadir=<datadir>
   kubectl -n store-data exec <restore-pod> -- chown -R mysql:mysql <datadir>
   ```

3. **Haz bootstrap de un solo nodo.** Elige el que tenga la posición más
   avanzada; revisa `grastate.dat` (`safe_to_bootstrap: 1`) y/o compara
   `wsrep_last_committed` antes de arrancarlo. Con el operador de MariaDB, usa
   su flag/anotación de bootstrap de Galera documentada en esa única instancia
   (mira los valores en `deploy/platform/operators/`); con un contenedor de
   MariaDB directo, arráncalo con `galera_new_cluster` / `--wsrep-new-cluster`.
   Nunca arranques todos los nodos con un estado de cluster obsoleto.

4. Cuando el primer nodo ya acepte escrituras, arranca los demás de uno en uno
   para que hagan SST/IST desde él (solo en el perfil HA de 3 nodos):

   ```sh
   kubectl -n store-data scale statefulset/<galera-statefulset> --replicas=3
   kubectl -n store-data get pods -o wide
   # En dev-lite: un solo pod; no escalar a 3 (ver docs/dev-lite-profile.md)
   ```

5. Verifica antes de volver a activar los escritores:

   ```sh
   kubectl -n store-data exec <galera-pod> -- mariadb -e "SHOW STATUS LIKE 'wsrep_cluster_size';"
   kubectl -n store-data exec <galera-pod> -- mariadb -e "SHOW STATUS LIKE 'wsrep_ready';"
   kubectl -n store-data exec <galera-pod> -- mariadb -e "SELECT COUNT(*) FROM <database>.<table>;"
   ```

   Lo esperado: `wsrep_cluster_size=3` en HA; **`wsrep_cluster_size=1` en dev-lite**;
   `wsrep_ready=ON`, y el número de filas coincide con el backup.
   Después vuelve a escalar `api`/`worker` y comprueba `/readyz`.

**Nota sobre la pérdida de quórum de Galera:** si pierdes dos nodos, no fuerces
a un nodo obsoleto a hacer bootstrap; verifica `safe_to_bootstrap` y elige la
copia más avanzada, o restaura desde backup. Evita el split-brain a toda costa.
En dev-lite este escenario no existe (ver [dev-lite-profile.md](dev-lite-profile.md)).

---

## 2. Replica set de MongoDB

Todos los comandos usan un usuario de aplicación/backup con privilegios
mínimos (no `root`) contra el Service del replica set en `store-data`; `rs0`
coincide con la configuración de Compose en `docker-compose.yml`.

### 2.1 Dump

```sh
kubectl -n store-data exec <mongo-pod> -- mongodump \
  --uri='mongodb://<user>:<password>@<mongo-service>.store-data.svc.cluster.local:27017/?replicaSet=rs0&authSource=<auth-db>' \
  --archive=/tmp/mongodump-<date>.archive --gzip

kubectl -n store-data cp <mongo-pod>:/tmp/mongodump-<date>.archive ./mongodump-<date>.archive
aws s3 cp mongodump-<date>.archive s3://<backup-bucket>/mongodb/
```

Para una restauración en un momento concreto, captura las entradas del oplog
desde el último dump (`--oplog` en el dump, o un tail separado del oplog) y
guárdalas junto al archivo.

### 2.2 Restauración

```sh
kubectl -n store scale deploy/api --replicas=0
kubectl -n store scale deploy/worker --replicas=0
kubectl -n store-data cp ./mongodump-<date>.archive <mongo-pod>:/tmp/mongodump-<date>.archive

kubectl -n store-data exec <mongo-pod> -- mongorestore \
  --uri='mongodb://<user>:<password>@<mongo-service>.store-data.svc.cluster.local:27017/?replicaSet=rs0&authSource=<auth-db>' \
  --archive=/tmp/mongodump-<date>.archive --gzip --drop --oplogReplay
```

`--drop` sobrescribe las colecciones existentes; úsalo solo después de
confirmar la base de datos destino. Escribe a través del Service del replica
set para que el primary aplique los cambios y los secondaries los repliquen.

Verifica:

```sh
kubectl -n store-data exec <mongo-pod> -- mongosh \
  'mongodb://<user>:<password>@<mongo-service>.store-data.svc.cluster.local:27017/?replicaSet=rs0&authSource=<auth-db>' \
  --eval 'rs.status().ok'
kubectl -n store-data exec <mongo-pod> -- mongosh \
  'mongodb://<user>:<password>@<mongo-service>.store-data.svc.cluster.local:27017/?replicaSet=rs0&authSource=<auth-db>' \
  --eval 'db.<collection>.countDocuments({})'
```

Lo esperado: un PRIMARY, dos SECONDARY, y el número de documentos coincide con
el backup. Después restaura las réplicas de la aplicación y comprueba `/readyz`
y las escrituras de reviews.

---

## 3. RabbitMQ

### 3.1 Definiciones (topología)

Las definiciones incluyen vhosts, usuarios, permisos, policies, exchanges,
queues y bindings, pero **no** el contenido de los mensajes. También están
versionadas en `deploy/platform/rabbitmq/`, que es la vía rápida para
recuperar la topología.

```sh
kubectl -n store-data get pods -o wide      # elige un <rabbitmq-pod>
kubectl -n store-data exec <rabbitmq-pod> -- rabbitmqctl export_definitions /tmp/definitions.json
kubectl -n store-data cp <rabbitmq-pod>:/tmp/definitions.json ./rabbitmq-definitions-$(date +%F).json
aws s3 cp rabbitmq-definitions-$(date +%F).json s3://<backup-bucket>/rabbitmq/
```

Para importarlas en un cluster sano:

```sh
kubectl -n store-data cp ./rabbitmq-definitions-<date>.json <rabbitmq-pod>:/tmp/definitions.json
kubectl -n store-data exec <rabbitmq-pod> -- rabbitmqctl import_definitions /tmp/definitions.json
```

### 3.2 Mensajes de quorum queues

Los datos de las quorum queues viven en los volúmenes persistentes de los
nodos de RabbitMQ (Longhorn en el destino K3s). Ruta de restauración:

1. Toma instantáneas de los PVC de Longhorn (a mano, desde la UI o con un
   comando del controlador) de forma programada.
2. Si pierdes el cluster, recréalo desde `deploy/platform/rabbitmq/`, restaura
   los PVC desde la instantánea elegida y después importa las definiciones.
3. Verifica la durabilidad y los tipos:

```sh
kubectl -n store-data exec <rabbitmq-pod> -- \
  rabbitmqctl list_queues name type messages messages_ready messages_unacknowledged consumers
kubectl -n store-data exec <rabbitmq-pod> -- rabbitmqctl list_vhosts
kubectl -n store-data get pvc -o wide
```

Lo esperado: todas las colas de negocio indican `quorum`, los bindings están
presentes y los PVC aparecen `Bound`. Si hay mensajes perdidos entre la
instantánea y la falla, vuelve a publicarlos desde el registro de idempotencia
del publicador, si lo hay; si no, anota la pérdida.

---

## 4. Redis (caché prescindible)

En el diseño actual de la aplicación (`docker-compose.yml`,
`application/index.js`), Redis solo guarda la lista de productos más baratos
durante 60 segundos. No hay persistencia AOF/RDB y **no hace falta
restaurarlo**. Tras una falla o un flush:

```sh
kubectl -n store-data exec <redis-pod> -- redis-cli ping
kubectl -n store-data exec <redis-pod> -- redis-cli FLUSHDB   # solo si sospechas que hay datos obsoletos
```

Después calienta la caché con el flujo de la cola `catalog.refresh` de
`deploy/platform/rabbitmq/` (publica un mensaje de refresco; el único worker
vuelve a llenarla) y confirma que el dashboard de cache-hit-rate se recupera.
Espera un aumento breve de latencia y más carga en MariaDB mientras esté fría.

---

## 5. Simulacro de restauración y visto bueno (manual, lo haces tú)

Tú haces un simulacro de restauración después de la migración; aquí no se
ejecutó nada. En el perfil ultra-lite de 2 GB tampoco: esto queda para cuando
tengas más RAM.

- [ ] Restaura el último backup de MariaDB en un namespace/cluster aislado y
      verifica `wsrep_cluster_size`, el número de filas y una consulta conocida.
- [ ] Restaura un dump de MongoDB en un replica set de prueba y compara los
      recuentos.
- [ ] Importa las definiciones de RabbitMQ en un cluster de prueba y confirma
      los tipos/bindings de las quorum queues; restaura una instantánea de PVC
      si la hay.
- [ ] Haz flush de Redis y confirma que se calienta sin 5xx con carga normal.
- [ ] Registra el RTO/RPO medido, sustituye los objetivos propuestos en este
      documento y actualiza el calendario si las cifras no son aceptables.
- [ ] Guarda el informe del simulacro con el registro de cambios; no des la
      migración por terminada hasta que esté hecho.
