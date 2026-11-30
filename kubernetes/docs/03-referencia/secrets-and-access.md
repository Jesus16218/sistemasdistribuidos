# Gestión de secretos y accesos

**Estado:** solo notas de procedimiento y diseño. No creé ni verifiqué ninguna
clave, token, cuenta, clave de age ni rol cloud. Cada elemento de la tabla de
abajo es un **prerrequisito externo** que tienes que aportar tú antes de
cualquier despliegue compartido. En tu perfil ultra-lite de 2 GB nada de esto
se creó: queda para cuando tengas más RAM.

## 1. Marcadores que tienes que sustituir antes de cualquier despliegue compartido

| Marcador / valor de ejemplo | Sustituir por | Dónde aparece |
|-----------------------------|--------------|------------------|
| `store.dev.example.com`, `store.example.com` | Nombres DNS reales | Ingress, overlays de Flux, runbooks, comprobaciones de Nagios |
| Rango de IPs de MetalLB / VIP del ingress | IPs que pertenezcan a tu red | `deploy/platform/` (MetalLB), registros DNS |
| IPs de nodos, usuarios SSH, credenciales de libvirt/cloud | Endpoints y credenciales reales de las VMs | `infra/terraform/envs/{dev,prod}`, `infra/terraform/modules/k3s-nodes` |
| Nombres del bucket S3 y de la tabla DynamoDB | Backend de estado real | `infra/terraform/bootstrap/` |
| `ghcr.io/jesus16218/sistemasdistribuidos/*` | Tu namespace de GHCR si es distinto | Workflows de GitHub, automatización de imágenes, manifiestos de deploy |
| Destinatario `age1...` / `age.key` | Tu propio par de claves age | `.sops.yaml`, secret de descifrado de Flux |
| URL del webhook de Slack | Webhook real, guardado como secret | `clusters/{dev,prod}`, `deploy/platform/{observability,wazuh}` |
| Email / issuer de ACME | Cuenta real del emisor TLS | `deploy/platform/security-core/` |
| Contraseñas de MariaDB root/backup/app | Contraseñas fuertes generadas | Secretos cifrados, comandos de backup |
| Usuario root de MongoDB + usuario de app con privilegios mínimos, secreto keyfile | Credenciales generadas | Secretos cifrados, URIs de `mongodump` |
| Contraseña de Redis (si se activa fuera de la red de confianza) | Credencial generada | Secretos cifrados |
| Usuario admin/monitoring de RabbitMQ | Credencial generada | Secretos cifrados, UI de management |
| Credenciales de admin de Nagios, admin/dashboard de Wazuh | Credenciales generadas | Secretos cifrados, Nagios externo |
| Tokens de autenticación de la API / configuración de rate-limit del ingress | Tokens/política reales | `deploy/base/` + `deploy/platform/security/` |

Pista: *no subas `.env`, `age.key` ni contraseñas al repositorio.*

## 2. Configurar SOPS + age

1. Genera un par de claves age en la máquina de quien opera (la clave privada
   nunca se sube):

```sh
age-keygen -o age.key
# imprime un destinatario público tipo age1xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

Guarda `age.key` en un gestor de contraseñas o una bóveda de secretos. Haz una
copia aparte del repositorio: si la pierdes, pierdes el acceso a los manifiestos
cifrados.

2. Crea `.sops.yaml` en la raíz del repositorio (lo haces tú, no lo creé yo) con
   las reglas de creación para archivos
   cifrados, por ejemplo:

```yaml
creation_rules:
  - path_regex: deploy/.*\.enc\.ya?ml$
    age: 'age1<your-public-recipient>'
  - path_regex: clusters/.*\.enc\.ya?ml$
    age: 'age1<your-public-recipient>'
```

3. Cifra los secretos antes de hacer commit:

```sh
sops --config .sops.yaml -e clusters/dev/secrets.yaml \
  > clusters/dev/secrets.enc.yaml
sops --config .sops.yaml -e clusters/dev/secrets.yaml \
  > clusters/dev/secrets.enc.yaml
```

El dueño del repositorio debe poner los archivos en texto plano en
`.gitignore`. Nunca pegues contraseñas reales en el historial de la shell ni en
los logs de CI.

4. Dale a Flux la clave de descifrado (por un canal aparte, cuando ya exista el
   cluster):

```sh
kubectl -n flux-system create secret generic sops-age \
  --from-file=age.agekey=./age.key
```

Los objetos `Kustomization` en `clusters/{dev,prod}/` deben declarar el
descifrado con SOPS, por ejemplo:

```yaml
spec:
  decryption:
    provider: sops
    secretRef:
      name: sops-age
```

Verifica después de la reconciliación:

```sh
flux get kustomizations -A
kubectl -n store get secrets -o wide
```

Lo esperado: Kustomizations `Ready=True` y los secretos de la aplicación
presentes, sin secretos en texto plano en Git. Si falla el descifrado, revisa el
nombre de la clave del secret y el destinatario age en `.sops.yaml`.

## 3. Configurar External Secrets

Para secretos alojados en la nube, lo preferido es External Secrets Operator en
`deploy/platform/security/` con un `ClusterSecretStore` autenticado mediante
OIDC/IRSA del proveedor cloud (sin claves cloud de larga duración en el
cluster).

- Define objetos `ExternalSecret` que proyecten secretos en `store`,
  `store-data`, `observability`, `security` y `flux-system` según haga falta.
- Mantén SOPS para todo lo que Flux deba descifrar directamente (por ejemplo,
  credenciales de descarga de imágenes usadas durante el bootstrap).

Verificación:

```sh
kubectl get clustersecretstores,secretstores -A
kubectl -n store get externalsecrets -o wide
kubectl -n store describe externalsecret <name>
kubectl -n store get secret <expected-secret> -o jsonpath='{.data}' | head -c 80
```

Lo esperado: `Ready=True`/`Synced=True`, el secret destino existe y no hay
valores en texto plano en Git. Nunca imprimas secretos completos en logs
compartidos.

## 4. GHCR y GitHub OIDC

1. En cada workflow de `.github/workflows/{ci,release,terraform}.yml`, usa el
   token OIDC de GitHub y el `GITHUB_TOKEN` de corta duración siempre que
   puedas:

```yaml
permissions:
  contents: read
  packages: write
  id-token: write
```

2. Ejemplo de login en el registro (sin usuario/contraseña de larga duración
   en los secretos del repo):

```yaml
- uses: docker/login-action@v3
  with:
    registry: ghcr.io
    username: ${{ github.actor }}
    password: ${{ secrets.GITHUB_TOKEN }}
```

3. Configura la confianza OIDC en el proveedor cloud y en cualquier entorno
   protegido (ajustes manuales en GitHub/cloud). Esto no se puede hacer desde
   esta máquina.

4. La automatización de imágenes de Flux necesita acceso de lectura a los
   paquetes privados de GHCR. Crea un token de bot fuera del repo e instálalo
   como pull secret:

```sh
kubectl -n flux-system create secret docker-registry ghcr-creds \
  --docker-server=ghcr.io \
  --docker-username=<bot-account> \
  --docker-password=<read-only-token>
```

5. Las firmas de imágenes de cosign (`release.yml`) deben ser verificadas por
   la política de Kyverno en `deploy/platform/security/`; confírmalo con:

```sh
kubectl get clusterpolicies.admissionregistration.k8s.io -o wide
```

## 5. Menos privilegios

- **Namespaces:** separa `store`, `store-data`, `observability`, `security`;
  NetworkPolicies con default-deny y permisos explícitos en
  `deploy/base/networkpolicies.yaml`.
- **Pod Security:** PSA `restricted` se aplica en `store`, donde todas las
  cargas son nuestras y están endurecidas (non-root, root FS de solo lectura,
  capabilities eliminadas, seccomp RuntimeDefault). Los namespaces de
  plataforma que corren charts de terceros (`store-data`, `observability`,
  `security`, `cert-manager`) aplican `baseline` y auditan/avisan
  `restricted`; `metallb-system` aplica `privileged` porque el speaker necesita
  NET_RAW/NET_ADMIN. Mira las etiquetas en
  `deploy/platform/namespaces/namespaces.yaml`.
- **RBAC:** los controladores de Flux, los agentes de Wazuh y las apps reciben
  solo los verbos que necesitan; nada de cluster-admin para service accounts de
  aplicación.
- **Bases de datos:** crea usuarios dedicados con privilegios mínimos para
  `api`, `worker` y los backups (MariaDB, MongoDB). No uses MongoDB `root` ni
  MariaDB `root` desde el código de la aplicación. Redis no debe ser accesible
  fuera de la red de confianza sin contraseña + TLS.
- **Registro:** CI recibe `packages: write` solo en los workflows de release;
  Flux solo lectura.
- **Wazuh:** la respuesta activa se mantiene conservadora; limita quién puede
  silenciar alertas.

Comandos de revisión (solo lectura):

```sh
kubectl auth can-i --list --as=system:serviceaccount:store:<app-sa>
kubectl -n store get serviceaccounts -o wide
kubectl get networkpolicies -A
kubectl get pods -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"/"}{.metadata.name}{"\n"}{end}'
```

## 6. Política de rotación (propuesta; la ejecuta quien opera)

| Secreto | Cadencia | Pasos de rotación |
|--------|---------|----------------|
| Contraseñas de DB/aplicación | 90 días e inmediatamente ante cualquier sospecha | Generar valor nuevo → actualizar el External Secret/archivo SOPS → commit → reconciliación de Flux → rolling restart de Deployments → verificar `/readyz` |
| Clave age | Solo ante sospecha de compromiso | Generar par nuevo → añadir nuevo destinatario → volver a cifrar todos los `*.enc.yaml` → actualizar el secret `sops-age` → quitar el destinatario/clave antiguo |
| Token bot de GHCR | 30-90 días | Emitir nuevo token de solo lectura → actualizar `ghcr-creds` → recrear pods si hace falta → revocar el token antiguo |
| Webhook de Slack | 90 días o ante fuga | Rotar el webhook en el proveedor → actualizar el secret → probar notificaciones de Flux/Grafana → revocar el antiguo |
| Confianza OIDC de CI | Anual o ante cambio de organización | Revisar condiciones de confianza → actualizar rol cloud/entorno de GitHub → verificar un workflow en dry-run |
| Certificados TLS | Automatizada por cert-manager | Vigilar caducidad con Nagios externo; verificar renovación a través del issuer ACME |

Ejemplo de flujo de rotación:

```sh
sops --config .sops.yaml -e clusters/dev/secrets.yaml > clusters/dev/secrets.enc.yaml
git add clusters/dev/secrets.enc.yaml && git commit -m 'rotate secrets'
git push origin <branch>
flux reconcile source git flux-system --with-source
flux reconcile kustomization <ks> -n flux-system --with-source
kubectl -n store rollout restart deploy/api
kubectl -n store rollout status deploy/api --timeout=5m
curl -fsS https://store.<env>.example.com/readyz
```

Si hay un compromiso, sigue [runbooks/security-incident.md](./runbooks/security-incident.md)
antes de hacer la rotación de rutina.

## 7. Lista de comprobación de accesos antes de desplegar (manual)

- [ ] Todos los marcadores de la sección 1 sustituidos.
- [ ] Par de claves age generado y clave privada guardada fuera de Git.
- [ ] `.sops.yaml` creado y todos los archivos de secretos cifrados antes del
      commit.
- [ ] Secret `sops-age` de Flux y el pull secret `ghcr-creds` (si aplica)
      instalados.
- [ ] External Secrets store/ClusterSecretStore conectado mediante OIDC/IRSA.
- [ ] Confianza OIDC de GitHub, protección de ramas y aprobaciones de entornos
      configuradas.
- [ ] Usuarios de DB con privilegios mínimos y tokens de API emitidos; las apps
      no usan cuentas root.
- [ ] Credenciales de Slack/Dependabot/cert-manager/Wazuh/Nagios aportadas
      desde fuera.
