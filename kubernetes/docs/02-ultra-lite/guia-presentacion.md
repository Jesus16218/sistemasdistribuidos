# Guía para presentar el proyecto (10 a 12 minutos)

No memorices nada: ten este archivo abierto y lee las frases con calma. Lo importante
es que **todo lo que digas esté respaldado por el acta de pruebas**.

## Antes de empezar

Marca esto cinco minutos antes:

- [ ] Docker Desktop detenido (no hace falta para nada).
- [ ] `sudo systemctl is-active k3s` → `active`.
- [ ] `export KUBECONFIG=/etc/rancher/k3s/k3s.yaml`.
- [ ] `kubectl get nodes` → `jhernandez` en `Ready`.
- [ ] Navegador abierto en `http://172.20.212.49/`.
- [ ] `flux get kustomizations -A` → `ultra-lite` en `Ready`.
- [ ] Terminal con la letra grande para que se vea desde lejos.

Ten también abiertas las pestañas del
[acta de pruebas](acta-pruebas-ultra-lite.md) y de
[gitops-lite.md](gitops-lite.md). Si algo falla en vivo, muestras el acta y sigues.

## Minuto 0-1 — Apertura

> «Les voy a presentar la migración de un stack basado en Docker Compose a
> Kubernetes. La limitación real era de **2 GB de RAM**, así que no pude levantar
> la plataforma completa de tres nodos: monté K3s directo en WSL, con un pod por
> servicio. Voy a mostrar qué funciona, qué se probó y qué quedó fuera por falta
> de memoria. No voy a esconder lo que no hice: está todo anotado en el plan y en
> el acta.»

## Minuto 1-3 — La arquitectura (dibuja cuatro cajas)

Dibuja esto en la pizarra o muéstralo con el dedo en el diagrama del plan:

```text
GitHub  →  Flux  →  K3s (nodo jhernandez)  →  pods + discos
```

Explicación corta:

> «GitHub guarda los manifiestos y ejecuta las pruebas allá arriba. Flux es un
> vigilante dentro del clúster: cuando ve un cambio en GitHub, lo aplica solo.
> K3s es Kubernetes ligero, y dentro corren web, api y worker, junto con MariaDB,
> MongoDB, Redis y RabbitMQ. Cada dato tiene un disco propio para no perder
> información cuando se reinicia un pod.»

## Minuto 3-5 — Demo en vivo

Ejecuta esto y comenta cada resultado:

```bash
export KUBECONFIG=/etc/rancher/k3s/k3s.yaml
kubectl get nodes -o wide
kubectl get pods -A
curl -s -o /dev/null -w '%{http_code}\n' http://172.20.212.49/
curl -s -o /dev/null -w '%{http_code}\n' http://172.20.212.49/api/healthz
```

> «Aquí ven el nodo `jhernandez` en `Ready`, con K3s 1.37.2. Todos los pods están
> `Running` o `Completed`. La web y la API responden 200. Eso es el estado real
> ahora mismo, no una captura.»

## Minuto 5-7 — GitOps

```bash
flux get sources git -A
flux get kustomizations -A
```

> «Estos dos controladores son los únicos que añadí de Flux: `source-controller`
> y `kustomize-controller`. La fuente lee la rama `main` del repo público y la
> Kustomization aplica `deploy/ultra-lite`. Está en `Ready` en la revisión
> `7083e60b`, y los commits principales son `21399f3`, `edaf5a3`, `7083e60` y
> `53820fb`. Los workflows de CI y release corrieron en GitHub con resultado
> `success`.»

Si quieres presumir de algo, menciona la prueba de drift:

> «Puse una etiqueta a mano en el Deployment de web, reconcilié con Flux y la
> etiqueta desapareció. Es la corrección de drift de la Fase 5: manda lo que está
> en Git, no lo que alguien cambie a mano.»

## Minuto 7-9 — Resultados medidos

Di esto sin abrir veinte ventanas:

> «Hice 14 pruebas reales y están en el acta en primera persona, con comando,
> resultado y veredicto. Las más representativas: review asíncrona con
> idempotencia, caché con `DBSIZE 1→0→1` y TTL; NetworkPolicies correctas; HPA
> con tope 2; pod-kill de web en 3 segundos, de api en 19 y de worker en 2;
> muerte de MariaDB con 503, recuperación en 15 segundos y los 12 productos de
> vuelta. En la prueba de carga la media fue 4 ms con caché y 39 ms sin ella.
> Al final, memoria disponible: unos 521 MiB con Flux instalado.»

## Minuto 9-11 — Sé honesto con lo que no se hizo

> «Del plan completo hay 49 puntos. Seis están completos, catorce parciales y
> veintinueve no aplican con 2 GB. Eso es aproximadamente el 27 % del plan total,
> o el 65 % de lo que sí era posible en este perfil. Quedaron fuera Terraform por
> falta de VMs, LGTM por decisión del profesor, Wazuh, TLS, HA de tres nodos y el
> cutover con DNS. No los marqué como hechos: están explicados en el plan. Lo que
> sigue pendiente incluso dentro de lo que sí hice es la prueba de restauración
> real de backups y que el clúster consuma las imágenes de GHCR, porque ahora
> usa las imágenes locales importadas a containerd.»

## Minuto 11-12 — Cierre

> «Con 2 GB prioricé que la aplicación funcionara de verdad y que la parte de
> GitHub quedara registrada y repetible. El código, los manifiestos, las
> imágenes locales, el acta y la documentación están en el repo. Eso es todo;
> gracias.»

## Si te preguntan…

| Pregunta | Respuesta corta |
|---|---|
| ¿Por qué no usaste Terraform? | No había VMs ni backend remoto, y el presupuesto era 2 GB. Quedó documentado como Fase 1 N/A. |
| ¿Por qué K3s y no k3d? | k3d mete K3s en Docker; Docker tenía un mount que rompía el kubelet. K3s corre directo en WSL. |
| ¿Por qué las imágenes son locales? | GHCR devolvió `denied` para las imágenes de la app. Las construí y las importé a containerd. |
| ¿GitOps sirve si no baja imágenes? | Sí: reconcilia configuración. Las imágenes siguen locales con `imagePullPolicy: Never`. |
| ¿Por qué no observabilidad? | Fase 6 suspendida por decisión del profesor y por RAM. `OTEL_ENABLED=false`. |
| ¿Qué pasa si falla el nodo? | Es un único nodo, por eso HA y quórum están N/A. La recuperación medida es de pod, no de nodo. |
| ¿Cómo demuestras que no inventaste los resultados? | El acta tiene comandos y salidas reales, y los commits están en GitHub. |
| ¿Cuánto cumpliste? | 27 % del plan completo; 65 % de lo aplicable con 2 GB. |

## Frases para no trabarte

- «Eso quedó fuera por RAM, no por falta de diseño: está en el plan.»
- «Lo que digo está medido; el acta tiene el comando y el resultado.»
- «No marqué como hecho lo que no ejecuté.»

## Enlaces que puedes abrir en vivo

- [Acta de 14 pruebas](acta-pruebas-ultra-lite.md)
- [GitOps lite](gitops-lite.md)
- [Perfil ultra-lite y presupuesto de memoria](ultra-lite-2gb.md)
- [Plan original con el estado real](../01-plan/PLATFORM-MIGRATION-PLAN.md)
- [Porcentaje de cumplimiento](../01-plan/MIGRATION.md)
