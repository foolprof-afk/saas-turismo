# TOOLS.md — Herramientas disponibles (OpenClaw, integración Guatetur)

> Propuesta de contenido. La forma real de registrar estas herramientas depende de la versión de
> OpenClaw instalada (plugin/skill/MCP — ver OPENCLAW_SETUP.md y MCP_SETUP.md). Este archivo
> documenta *qué* debe estar disponible, no garantiza que OpenClaw lo detecte automáticamente.

## Herramientas (mapeadas a la API real — ver API_DOCUMENTATION.md)

| Herramienta | Fase | Endpoint real | Notas |
|---|---|---|---|
| `search_services` | B | `GET /servicios?limit=100` + filtro local | No hay `q` en servidor aún (gap G1) |
| `get_service_details` | B | `GET /servicios/:id` | — |
| `get_service_price` | B | `GET /servicios/:id` (`precioBase`/`moneda`) | El total real con lista de precios solo se confirma al crear la cotización |
| `get_availability` | B | — | Sin fuente; responder siempre "desconocido" (gap G4) |
| `get_booking_policies` | B | — | Sin endpoint; usar texto fijo acordado con el usuario hasta implementar gap G5 |
| `find_customer` | C | — | No implementado (gap G2) — no habilitar hasta tenerlo |
| `get_conversation_status` | C | — | No implementado (gap G6) — no habilitar hasta tenerlo |
| `list_customer_quotes` | C | `GET /cotizaciones?clienteId=` | Requiere JWT de operador con acceso al cliente |
| `get_quote_details` | C | `GET /cotizaciones/:id` | — |
| `create_customer` | C | `POST /clientes` | Sin deduplicación aún (gap G3) — usar con cuidado |
| `create_quote` | C | `POST /cotizaciones` | Un solo servicio real por línea, nunca inventado |
| `get_quote_link` | C | `GET /cotizaciones/:id/enlace` | Única fuente válida del enlace público |
| `request_human_handoff` | C | — | No implementado (gap G6) |

## Credenciales

El skill `guatetur-api` (ver `skills/guatetur-api/SKILL.md`) se autentica con un usuario de
backend dedicado a OpenClaw (rol `vendedor`, permisos mínimos), **no** con credenciales de un
vendedor humano real. El JWT se almacena como variable de entorno del proceso de OpenClaw
(`GUATETUR_API_TOKEN` o se obtiene en caliente vía `POST /auth/login` con
`GUATETUR_API_EMAIL`/`GUATETUR_API_PASSWORD`, ver `.env.example`), nunca hardcodeado en este
archivo ni en el prompt del agente.

## Notas de entorno

- Base URL de pruebas: a definir por el usuario (entorno de staging, no
  `turismoasociados.online` hasta Fase D).
- Zona horaria de todas las fechas de negocio: `America/Guatemala`.
