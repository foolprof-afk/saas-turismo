# SKILL.md — guatetur-api (adaptador REST para OpenClaw)

> Propuesta de skill. No instalado ni probado contra una instancia real de OpenClaw (versión
> pendiente de verificar). El objetivo de este skill es exponer las funciones de
> AI_INTEGRATION_PLAN.md §3 como llamadas simples que OpenClaw pueda invocar, reutilizando
> exclusivamente la API REST existente — sin reimplementar lógica de negocio.

## Qué hace

Un cliente HTTP delgado (un script, p. ej. Node/TypeScript o Python, según lo que soporte la
versión real de OpenClaw instalada) que:

1. Mantiene un JWT vigente del usuario dedicado de OpenClaw (login contra `POST /auth/login`,
   re-login automático si una llamada responde `401`).
2. Expone una función por cada fila de la tabla de `TOOLS.md`, cada una siendo una llamada directa
   a su endpoint real documentado en `API_DOCUMENTATION.md`/`openapi.yaml` — sin lógica de
   negocio propia (ni cálculo de precio, ni de factor de lista de precios, ni de conversión de
   moneda: todo eso ya lo hace el backend).
3. Nunca expone funciones de Fase C (`find_customer`, `create_customer`, `get_conversation_status`,
   `request_human_handoff`) hasta que los gaps G2/G3/G6 de AI_INTEGRATION_PLAN.md estén
   implementados y probados — en Fase B, el skill solo debe registrar las funciones de solo
   lectura de catálogo.

## Ejemplo de función (pseudocódigo, agnóstico de versión de OpenClaw)

```ts
async function getServiceDetails(servicioId: string) {
  const res = await fetch(`${BASE_URL}/servicios/${servicioId}`, {
    headers: { Authorization: `Bearer ${await getToken()}` },
  });
  if (!res.ok) throw new Error(`API error ${res.status}`);
  return res.json(); // nunca transformar/inventar campos aquí
}
```

## Qué NO hace

- No guarda datos personales fuera de lo que ya persiste la API (sin base de datos propia del
  skill).
- No reintenta silenciosamente una creación de cotización fallida sin verificar primero si ya se
  creó (idempotencia — ver gap G9, pendiente de implementar antes de habilitar `create_quote` en
  producción).
- No construye URLs de enlaces: siempre usa el valor devuelto por la API.

## Pendiente antes de usar en Fase C

- Confirmar en qué lenguaje/formato espera skills la versión real de OpenClaw instalada (este
  documento usa TypeScript como ejemplo ilustrativo, no como decisión final).
- Implementar idempotencia y manejo de timeout de creación (gap G9) antes de habilitar
  `create_quote` fuera de pruebas.
