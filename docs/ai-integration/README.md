# docs/ai-integration — Integración IA (OpenClaw + GPT) para Guatetur / Turismo Asociados

**Fase A completada**: auditoría y documentación, sin ningún cambio en código de aplicación, base
de datos ni producción.

**Fase B autorizada y en curso (2026-12-19)**: `search_services` (G1) y la simulación de precio
(`get_service_price` sin crear cotización) están implementados en código, en la rama
`feature/ai-integration-fase-b`, y compilan sin errores — **no desplegados a ningún entorno**. El
usuario pidió dejar G5 (corrección de la regla de anticipo en `LinksPagoService`) como gap
documentado por ahora, sin tocar ese código. Falta: desplegar la rama a un entorno de pruebas,
crear el usuario dedicado `catalogo_web` y conectar un GPT real — ninguno de esos tres pasos se
ejecuta sin autorización explícita adicional (ver `AI_INTEGRATION_PLAN.md` §5).

## Índice y orden de lectura recomendado

1. **[AUDIT.md](./AUDIT.md)** — Diagnóstico: qué existe, qué falta, qué se propone. Empezar aquí.
2. **[API_DOCUMENTATION.md](./API_DOCUMENTATION.md)** — Contratos reales de la API actual.
3. **[openapi.yaml](./openapi.yaml)** — Spec OpenAPI de los endpoints reales existentes.
4. **[openapi-gpt-readonly.yaml](./openapi-gpt-readonly.yaml)** — Subconjunto de solo lectura para GPT Actions.
5. **[AI_INTEGRATION_PLAN.md](./AI_INTEGRATION_PLAN.md)** — Plan por fases, gaps a cerrar, seguridad.
6. **[GPT_INSTRUCTIONS.md](./GPT_INSTRUCTIONS.md)** / **[GPT_SETUP.md](./GPT_SETUP.md)** — Asistente GPT (Fase B).
7. **[openclaw/](./openclaw/)** (`AGENTS.md`, `SOUL.md`, `TOOLS.md`, `skills/guatetur-api/SKILL.md`) — Propuesta para OpenClaw (versión no verificada).
8. **[OPENCLAW_SETUP.md](./OPENCLAW_SETUP.md)** — Instalación/configuración de OpenClaw en pruebas.
9. **[MCP_SETUP.md](./MCP_SETUP.md)** — Propuesta de servidor MCP (si resulta necesario).
10. **[.env.example](./.env.example)** — Nombres de variables, sin credenciales.
11. **[TEST_PLAN.md](./TEST_PLAN.md)** + **[fixtures/](./fixtures/)** — Casos de aceptación, ninguno ejecutado aún.

## Estado de cada componente

| Componente | Estado |
|---|---|
| Auditoría del repo real | Completa |
| Documentación de API real | Completa |
| OpenAPI (real + subconjunto GPT) | Completa, actualizada con los endpoints de Fase B |
| Plan de integración por fases | Completa |
| `search_services` (G1) | **Implementado en código, no desplegado** |
| `get_service_price` / simulación de precio | **Implementado en código, no desplegado** |
| Regla de anticipo vigente (G5) | Confirmada (30%/100% día-antes); **corrección de código diferida a pedido del usuario** |
| Instrucciones/setup de GPT | Completa; conexión real de un GPT aún no ejecutada |
| Documentos de OpenClaw | Propuesta, versión no verificada, no instalado |
| Setup de OpenClaw | Propuesta, no ejecutado |
| MCP | Propuesta condicional, no implementado |
| `.env.example` | Completo (solo placeholders) |
| Plan y fixtures de pruebas | Completo, **ninguna prueba ejecutada** |

## Qué falta para cerrar Fase B

- Desplegar la rama `feature/ai-integration-fase-b` a un entorno de pruebas.
- Crear el usuario dedicado `catalogo_web` (ver `GPT_SETUP.md`/`.env.example`).
- Conectar y probar un GPT real usando `openapi-gpt-readonly.yaml`.

Ninguno de estos tres pasos se ejecuta sin autorización explícita adicional, al implicar una
acción sobre un entorno real (deploy, alta de usuario, publicación de un GPT). Quedan además tres
preguntas abiertas en `AUDIT.md` §12 (horario de salida, identidad de "Orlando", proveedor de
WhatsApp) relevantes para Fase C.

## Qué NO se hizo

- No se modificó ningún archivo de `frontend/`.
- No se ejecutó ninguna migración de base de datos.
- No se desplegó la rama `feature/ai-integration-fase-b` a ningún entorno (ni pruebas ni producción).
- No se corrigió `LinksPagoService.calcularAbonoAutomatico` (diferido a pedido del usuario).
- No se envió ningún mensaje de WhatsApp real.
- No se creó ninguna cotización real.
- No se instaló OpenClaw ni ningún servidor MCP.
- No se creó ningún usuario `catalogo_web` ni se publicó ningún GPT.

## Siguiente paso

Autorizar explícitamente el despliegue de `feature/ai-integration-fase-b` a un entorno de pruebas
y la creación del usuario `catalogo_web`, para poder conectar y validar un GPT de prueba real
(criterio de éxito de Fase B en `AI_INTEGRATION_PLAN.md` §7).
