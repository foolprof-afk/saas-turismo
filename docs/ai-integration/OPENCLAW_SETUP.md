# OPENCLAW_SETUP.md — Instalación y configuración en entorno de pruebas

> No se instaló ni ejecutó OpenClaw en esta auditoría. Este documento describe los pasos
> genéricos esperados; cada paso marcado **[VERIFICAR]** depende de la versión real que se
> instale y debe confirmarse en el entorno de pruebas antes de avanzar a Fase C.

## 1. Entorno de pruebas (no producción)

- Levantar OpenClaw en una máquina/contenedor separado del VPS de producción
  (`2.24.118.206`, `/opt/saas-turismo`) — nunca en el mismo host que corre el backend/DB de
  producción, para que un fallo de OpenClaw no afecte el servicio real.
- Backend objetivo: idealmente una copia de staging del backend NestJS con base de datos de
  prueba (fixtures sintéticos, ver TEST_PLAN.md) — no `turismoasociados.online` hasta Fase D.

## 2. Instalación **[VERIFICAR versión y método de instalación reales]**

Pasos genéricos a adaptar:
1. Instalar OpenClaw según su documentación oficial de la versión elegida.
2. Crear el workspace del agente con los archivos de `openclaw/` de esta carpeta
   (`AGENTS.md`, `SOUL.md`, `TOOLS.md`) copiados o referenciados según el mecanismo real de la
   versión instalada.
3. Registrar el skill `guatetur-api` (`skills/guatetur-api/SKILL.md`) según el mecanismo de
   plugins/skills de esa versión — **no asumir que basta con crear los archivos .md**: confirmar
   si se requiere un paso explícito de registro/activación.

## 3. Conexión con la API

- Variables de entorno del proceso de OpenClaw (ver `.env.example` de esta carpeta):
  `GUATETUR_API_BASE_URL`, `GUATETUR_API_EMAIL`, `GUATETUR_API_PASSWORD`.
- El usuario dedicado (`GUATETUR_API_EMAIL`) debe existir en el entorno de pruebas con rol
  `vendedor` y sin acceso a otras agencias.
- Prueba de conexión:
  ```
  curl -s -X POST <GUATETUR_API_BASE_URL>/auth/login \
    -H "Content-Type: application/json" \
    -d '{"email":"<GUATETUR_API_EMAIL>","password":"<GUATETUR_API_PASSWORD>"}'
  ```
  Debe devolver `200` con un `accessToken`.

## 4. Permisos y recepción de eventos

- En esta fase (B/C) OpenClaw no recibe webhooks de WhatsApp reales (no existe integración, ver
  AUDIT.md §7) — cualquier "evento entrante" en pruebas debe simularse manualmente (mensajes de
  texto directos al agente en el entorno de pruebas), no conectarse a un número real todavía.
- Confirmar **[VERIFICAR]** si la versión instalada soporta limitar permisos de skill a
  operaciones de lectura/escritura específicas, o si el control debe hacerse enteramente dentro
  del propio skill (`guatetur-api`) como se diseñó en `SKILL.md`.

## 5. Salida estructurada y handoff

- El mensaje de 4 líneas (nombre, teléfono, código, enlace) debe generarse como texto plano
  simple, usando únicamente datos devueltos por la API real en esa sesión — confirmar
  **[VERIFICAR]** si la versión instalada soporta plantillas de salida estructurada o si debe
  construirse como lógica dentro del skill.
- `request_human_handoff` no tiene backend real aún (gap G6) — en esta fase, cualquier "handoff"
  debe registrarse manualmente/fuera de banda hasta que se implemente.

## 6. Desactivación

- Para desactivar el agente en cualquier momento: revocar el usuario dedicado
  (`estado: INACTIVO` en `Usuario`, vía BackOffice) — esto invalida inmediatamente cualquier JWT
  nuevo y, en la próxima verificación de `JwtStrategy`, también los JWT ya emitidos para ese
  usuario deberán re-autenticarse (el guard revalida el estado del usuario en cada petición).
- Alternativamente, detener el proceso/contenedor de OpenClaw directamente.
