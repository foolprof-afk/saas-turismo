# MCP_SETUP.md — Propuesta de servidor MCP (si resulta viable)

> No existe ningún servidor MCP en el repositorio actual. Este documento es una propuesta de
> Fase C, condicionada a que el transporte/autenticación de MCP sea compatible con el cliente que
> finalmente se use (OpenClaw u otro) — no se asume disponibilidad sin confirmarlo.

## Por qué un MCP aquí

Un servidor MCP permitiría exponer las mismas funciones de `AI_INTEGRATION_PLAN.md §3` a
cualquier cliente compatible con el protocolo (no solo OpenClaw), sin duplicar lógica: el
servidor MCP sería un wrapper delgado sobre la API REST existente, igual que el skill
`guatetur-api` descrito en `openclaw/skills/guatetur-api/SKILL.md` — de hecho, podrían compartir
el mismo cliente HTTP interno.

## Diseño propuesto

- **Transporte**: stdio para uso local/desarrollo, o HTTP+SSE si el cliente final lo requiere
  — a decidir según qué transporte soporte el cliente MCP real que se use (no asumir que ambos
  están disponibles sin confirmarlo).
- **Autenticación hacia el backend**: el servidor MCP mantiene su propio JWT de un usuario
  dedicado (igual patrón que OpenClaw, ver `OPENCLAW_SETUP.md` §3), nunca delega credenciales al
  cliente MCP que lo invoca.
- **Herramientas MCP expuestas** (nombres iguales a los "tools" del contrato funcional):
  - Fase B: `search_services`, `get_service_details`, `get_service_price`, `get_availability`
    (siempre "desconocido"), `get_booking_policies`.
  - Fase C (tras implementar los gaps G2/G3/G6/G9): `find_customer`, `get_conversation_status`,
    `list_customer_quotes`, `get_quote_details`, `create_customer`, `create_quote`,
    `get_quote_link`, `request_human_handoff`.
- **Validación de entrada**: esquemas estrictos por herramienta (mismos tipos que
  `openapi.yaml`/`openapi-gpt-readonly.yaml`), rechazando cualquier campo no esperado — el
  servidor MCP nunca debe reenviar un `agenciaId` que le pase el modelo; siempre usa el de su
  propio usuario dedicado autenticado.

## Esqueleto de implementación (ilustrativo, no instalado)

```ts
// backend-independiente, o un módulo nuevo que reutiliza el mismo cliente HTTP que guatetur-api
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

const server = new McpServer({ name: "guatetur-api", version: "0.1.0" });

server.tool("get_service_details", { servicioId: z.string() }, async ({ servicioId }) => {
  const data = await apiClient.get(`/servicios/${servicioId}`); // mismo cliente que SKILL.md
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
});
```

## Pendiente de confirmar antes de implementar

- Si el cliente final (OpenClaw, GPT u otro) realmente va a consumir el servidor vía MCP, o si
  basta con el skill REST directo de `openclaw/skills/guatetur-api/` — evitar construir el MCP si
  no hay un consumidor real que lo necesite (no sobre-ingeniería).
- Qué SDK/versión de MCP usar, una vez se confirme el cliente objetivo.
