# Comandos del perfil ultra-lite (2 GB) en K3s directo dentro de WSL.
# Sin Terraform, Flux ni objetivos destructivos.

SHELL := /bin/sh

.PHONY: help validate status ultra-lite ultra-lite-images ultra-lite-images-rebuild

help:
	@echo "Targets:"
	@echo "  validate                 Comprueba kustomize, bash y sintaxis Node"
	@echo "  status                   Estado de nodos, pods, colas y salud"
	@echo "  ultra-lite               Despliega/reconcilia el perfil de 2 GB"
	@echo "  ultra-lite-images        Construye/importa las imágenes locales"
	@echo "  ultra-lite-images-rebuild Fuerza la reconstrucción de imágenes"

validate:
	@for d in $$(find deploy -name kustomization.yaml -exec dirname {} \; | sort -u); do \
	  kubectl kustomize "$$d" >/dev/null || exit 1; \
	done
	bash -n scripts/k3s-ultra-lite.sh
	bash -n scripts/ultra-lite-images.sh
	bash -n web/docker-entrypoint.sh
	node --check application/index.js
	node --check worker/index.js
	@echo "validacion OK"

status:
	kubectl get nodes -o wide
	kubectl -n store get deploy,pods,svc,ingress,hpa,pdb -o wide
	kubectl -n store-data get deploy,pods,pvc -o wide
	curl -s -o /dev/null -w 'web=%{http_code}\n' http://172.20.212.49/
	curl -s -o /dev/null -w 'healthz=%{http_code}\n' http://172.20.212.49/api/healthz

ultra-lite:
	bash scripts/k3s-ultra-lite.sh

ultra-lite-images:
	bash scripts/ultra-lite-images.sh

ultra-lite-images-rebuild:
	bash scripts/ultra-lite-images.sh --rebuild
