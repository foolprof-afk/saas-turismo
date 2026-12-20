# AI_INTEGRATION_PLAN.md — Plan de implementación (OpenClaw + GPT, Guatetur)

> Basado en AUDIT.md y API_DOCUMENTATION.md. Ninguna fase posterior a la A se ejecuta sin
> autorización explícita del usuario, en rama separada y entorno de pruebas, tal como exige el
> encargo (Sección 2 y 10).

## 1. Arquitectura propuesta

```
Cliente WhatsApp ──▶ Proveedor de mensajería (webhook) ──▶ NUEVO: WhatsAppWebhookController
                                                                 │ (firma HMAC, dedupe por messageId)
                                                                 ▼
                                                        NUEVO: ConversationService
                                                     (estado, bloqueo, asignación operador)
                                                                 │
                              ┌──────────────────────────────────┼──────────────────────────────────┐
                              ▼                                  ▼                                  ▼
                 Reutiliza ServiciosService          Reutiliza CotizacionesService         Reutiliza ClientesService
                 (catálogo, precio)                  (crear/leer cotización, enlace)        (+ NUEVO: find_customer)
```

Ningún componente nuevo reimplementa precios, factores de lista de precios, conversión de
moneda ni generación de enlaces: todo pasa por los servicios NestJS existentes
(`CotizacionesService`, `ServiciosService`, `ClientesService`, `LinksPagoService`), llamados
tanto por el Back Office actual como por el nuevo adaptador de IA. El modelo (GPT u OpenClaw)
nunca calcula un precio ni construye una URL: solo recibe el resultado ya calculado por el
servidor y decide qué decir.

## 2. Gaps a cerrar (nuevo código necesario, con autorización)

| # | Gap | Alcance mínimo propuesto |
|---|---|---|
| G1 | `search_services` | **Implementado (2026-12-19, rama `feature/ai-integration-fase-b`).** `q` agregado a `GET /servicios` (`FiltrosServicioDto`), `contains` insensitive sobre `nombre`/`descripcion` + coincidencia exacta en `palabrasClave`, combinado con `whereCatalogo` vía AND (`ServiciosService.whereBusqueda`). No desplegado aún. |
| G2 | `find_customer` por teléfono | Nuevo endpoint `GET /clientes?telefono=` con normalización (quitar espacios/guiones, comparar últimos 8 dígitos) en `ClientesService`. Sin revelar coincidencias ambiguas: si hay más de un match, el endpoint no debe exponer datos de ambos — devolver "ambiguo" y dejar que el flujo escale a humano. |
| G3 | Deduplicación en `create_customer` | Antes de `POST /clientes`, chequear por teléfono normalizado; si existe, reutilizar en vez de duplicar. |
| G4 | `get_availability` | Dejarlo como "desconocido" siempre (sin nuevo código) hasta decidir si se construye un contador real de cupos por servicio/fecha — **requiere decisión de negocio, no solo técnica**. |
| G5 | `get_booking_policies` | **Dos pasos — paso 1 diferido a pedido del usuario (2026-12-19).** (1) Corregir `LinksPagoService.calcularAbonoAutomatico` para que calcule 30% de anticipo habitual y exija 100% solo si el servicio es el mismo día o un día antes — eliminar el umbral de 50% (montos ≤Q100) y el piso de Q500, que no reflejan la política vigente. El usuario decidió **dejarlo documentado como gap pendiente por ahora** y avanzar solo con Fase B; la corrección del código de pagos queda bloqueada hasta nueva autorización explícita. (2) El endpoint de políticas no se implementa todavía porque expondría la regla real (incorrecta) del código — se hace depende de (1). |
| G6 | Modelo de conversación/operador | Nuevos modelos Prisma: `Conversacion` (agenciaId, clienteId/telefono, operadorAsignadoId, iaBloqueada, saludoEnviado, ultimaActividad) y `ConversacionEvento` (auditoría). Nuevos endpoints `get_conversation_status`, `request_human_handoff`. |
| G7 | API key / cuenta de servicio | Nuevo mecanismo de autenticación por token de servicio (no JWT humano) con scopes mínimos por agente (GPT: solo lectura catálogo; OpenClaw: lectura + creación limitada). Alternativa más simple sin tocar `JwtStrategy`: usuarios dedicados (`gpt.guatetur@...`, `openclaw.guatetur@...`) con rol de permisos mínimos y contraseña robusta rotada — evaluar con el usuario cuál prefiere antes de implementar. |
| G8 | Rate limiting | Instalar `@nestjs/throttler`, aplicar al menos a `/auth/login` y a los endpoints usados por agentes externos. |
| G9 | Webhook WhatsApp | Nuevo `WhatsAppWebhookController`, mismo patrón que `LinksPagoWebhookController` (HMAC, `rawBody`), dedupe por `messageId` del proveedor, idempotencia en creación de cotización (clave de idempotencia persistida). |
| G10 | Horario de salida en catálogo | Decidir con el usuario si se agrega campo(s) a `Servicio` o se documenta que hoy no existe y se responde "consultar con un asesor". |

## 3. Contrato de herramientas — mapeo final propuesto

Reusa exactamente los nombres orientativos del encargo. Columna "Fase" indica en qué fase se
habilita (ver §5).

| Herramienta | Fase | Implementación |
|---|---|---|
| `search_services` | B | **Implementado.** `GET /servicios?q=&limit=` (G1) |
| `get_service_details` | B | `GET /servicios/:id` (existente) |
| `get_service_price` | B | **Implementado.** `POST /cotizaciones/simular` (`CotizacionesService.simularPrecio`), reutiliza `construirItems`/`resolverListaPrecio`/`resolverMoneda` sin crear cotización. |
| `get_availability` | B | Siempre "desconocido" hasta decisión de negocio (G4) |
| `get_booking_policies` | B | **Diferido** — depende de G5 paso (1), que el usuario pidió dejar pendiente (2026-12-19). |
| `find_customer` | C | G2 |
| `get_conversation_status` | C | G6 |
| `list_customer_quotes` / `get_quote_details` | C | `GET /cotizaciones?clienteId=` / `GET /cotizaciones/:id` (existente, requiere autenticación de operador) |
| `create_customer` | C | G3 |
| `create_quote` | C | `POST /cotizaciones` (existente) + idempotencia (G9) |
| `get_quote_link` | C | `GET /cotizaciones/:id/enlace` (existente) |
| `request_human_handoff` | C | G6 |

## 4. Seguridad y concurrencia (Sección 7 del encargo aplicada)

- **Credenciales independientes**: un usuario dedicado por agente (GPT, OpenClaw) y por agencia,
  con rol de permisos mínimos, revocable cambiando el estado a `INACTIVO` (ya soportado por
  `JwtStrategy`, que revalida en cada petición).
- **GPT solo lectura de catálogo**: usar exclusivamente `openapi-gpt-readonly.yaml`; el usuario
  dedicado para GPT no debe tener rol `vendedor`/`admin`, solo acceso a `GET /servicios`,
  `GET /servicios/:id`, `GET /monedas`.
- **OpenClaw lectura + creación limitada**: el usuario dedicado puede tener rol `vendedor` (es el
  mínimo rol real que permite `POST /cotizaciones`), pero el *adaptador* de OpenClaw (no el
  modelo) debe bloquear en su propio código cualquier llamada a `PATCH`/`DELETE` de cotizaciones,
  incluso aunque el rol técnicamente lo permita — defensa en profundidad.
- **No confiar en el modelo**: todo precio, `agenciaId` y permiso se resuelve en el servidor
  (ya garantizado hoy, ver AUDIT.md §3) — el adaptador de IA solo pasa `servicioId`s y datos de
  texto, nunca precios ni totales.
- **Auditoría**: ya automática vía `LogActividadInterceptor` en cuanto el adaptador pase por los
  controllers NestJS reales con JWT — no requiere trabajo adicional.
- **Idempotencia**: `create_quote` debe recibir una clave de idempotencia del lado del adaptador
  (no existe hoy en `CotizacionesService.create`) para que un reintento de webhook no duplique la
  cotización — nuevo campo/tabla a diseñar en Fase C, no en Fase A/B.
- **Bloqueo transaccional por conversación**: el modelo `Conversacion` (G6) debe exponer un
  estado verificable antes de crear/enviar, y la creación de cotización + envío del mensaje de 4
  líneas debe ser una operación que revise ese estado inmediatamente antes de ejecutar (para
  evitar que un humano tome control justo en el medio).

## 5. Fases (coincide con la Sección 10 del encargo)

- **Fase A (actual, completada con este plan)**: auditoría y documentación, sin cambios de
  aplicación. **Entregado.**
- **Fase B (autorizada 2026-12-19, en curso)**: implementar G1 y el endpoint de "simulación de
  precio" sin crear cotización — **código completo en la rama `feature/ai-integration-fase-b`,
  compila sin errores (`tsc --noEmit`), no desplegado**. G5 queda diferido a pedido explícito del
  usuario (ver §2). Pendiente: desplegar la rama a un entorno de pruebas, crear el usuario
  dedicado `catalogo_web` (ver `GPT_SETUP.md`/`.env.example`) y conectar un GPT de prueba usando
  `openapi-gpt-readonly.yaml` — ninguno de estos tres pasos se ejecuta sin autorización explícita
  adicional, al implicar una acción sobre un entorno real (deploy, alta de usuario, publicación de
  un GPT). Criterio de éxito: el GPT consulta una tarifa real del catálogo sin inventar datos.
- **Fase C (requiere autorización)**: G2, G3, G6, G7, G8, G9; OpenClaw en sandbox con creación
  limitada de cotizaciones (datos sintéticos), sin WhatsApp real, con idempotencia y bloqueo
  transaccional verificados por pruebas.
- **Fase D (requiere autorización explícita)**: piloto supervisado con WhatsApp real de un
  número/agencia de prueba, antes de cualquier despliegue a producción de Guatetur.

## 6. Rollback

Cada fase se implementa en una rama separada de `deploy/pagos-parciales`
(ej. `feature/ai-integration-fase-b`). Ningún cambio toca modelos existentes de forma destructiva:
los nuevos modelos (`Conversacion`, etc.) son aditivos. Si una fase falla en pruebas, revertir es
simplemente no mergear la rama — no hay migración irreversible planeada en ninguna fase hasta que
el usuario apruebe Fase D.

## 7. Criterios de aceptación por fase

- **B**: GPT de prueba responde un precio real de un servicio del catálogo de Guatetur, en la
  moneda correcta, sin datos inventados; verificado manualmente contra `GET /servicios/:id`.
- **C**: OpenClaw en sandbox crea una cotización sintética, genera su enlace público real, y el
  mensaje de 4 líneas (nombre, teléfono, código, enlace) se compone con datos reales devueltos por
  la API — no inventados por el modelo. Casos de aceptación detallados en TEST_PLAN.md.
- **D**: piloto con al menos un número de WhatsApp de prueba, supervisado, sin incidentes de
  envío a clientes reales, antes de solicitar autorización de despliegue a producción.
