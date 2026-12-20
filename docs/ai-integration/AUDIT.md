# AUDIT.md — Auditoría técnica para integración OpenClaw + GPT (Guatetur / Turismo Asociados)

> Fase A (solo lectura). Ningún archivo de aplicación, dato ni configuración de producción fue
> modificado para producir este documento. Todas las referencias de archivo:línea corresponden
> al código real en `/Users/orlandojardines/saas-turismo` (rama `deploy/pagos-parciales`) al
> momento de esta auditoría.

## 0. Resumen de hallazgos

El núcleo comercial (cotizaciones → reservas → pagos) es maduro, está bien aislado por
`agenciaId` y es reutilizable tal cual por una integración externa vía su API REST actual. **No
existe ninguna pieza de WhatsApp, IA, conversación, operador o API key** en el repo — todo lo que
pide la Sección 6/7 del encargo (`get_conversation_status`, `request_human_handoff`, bloqueo de
IA, asignación a "Orlando", mensajería) debe construirse desde cero. Ya existe un documento previo
(`manual-agente-cotizaciones.md`, raíz del repo) escrito para instruir a un agente a crear
cotizaciones por API; esta auditoría lo confirma y lo extiende, no lo duplica.

| Área | Estado |
|---|---|
| Auth / multi-tenant / roles | **Existe**, maduro |
| Catálogo de servicios (precio, duración, moneda) | **Existe** |
| Horarios por servicio | **Parcial** (solo vía `ItinerarioServicio` de una reserva ya creada, no del catálogo) |
| Punto de salida / recogida | **Existe** (`PuntoRecogida`), pero no exclusión/inclusión textual estructurada |
| Disponibilidad/capacidad | **No existe** (campos sin validar) |
| Clientes (buscar, deduplicar) | **No existe búsqueda por teléfono**; CRUD genérico sin dedupe |
| Cotizaciones (crear/leer/confirmar/enlace) | **Existe**, completo |
| Enlaces públicos de cotización | **Existe** (HMAC + link corto) |
| WhatsApp | **No existe** (solo `wa.me` manual en frontend) |
| IA / chatbot / conversación | **No existe en absoluto** |
| Asignación/bloqueo de operador | **No existe** |
| API key / cuenta de servicio para integraciones | **No existe** (solo JWT humano) |
| Rate limiting | **No existe** |
| Auditoría de acciones | **Existe** (`LogActividad` + interceptor automático) |
| Webhook firmado (patrón de referencia) | **Existe** (pasarelas de pago, HMAC/Svix) |

## 1. Inventario de módulos reales (`backend/src/modules/`)

```
comercial/   clientes, cotizaciones, ordenes-servicio, pasajeros, reservas, vouchers
finanzas/    links-pago, liquidaciones, pagos
mantenedores/ agencias, formas-pago, guias, impuestos, listas-precio, logs, monedas,
              pasarelas-pago, plantillas-itinerario, proveedores, puntos-recogida, roles,
              rutas, servicios, tipos-proveedor, tipos-servicio, usuarios, vehiculos
operacion/   checkin, itinerarios
links-cortos/
auth/        (fuera de modules/, en backend/src/auth/)
```

No hay prefijo global de API (`main.ts:8-38`): las rutas van directo en la raíz
(`POST /cotizaciones`, no `/api/cotizaciones`). CORS está abierto sin restricción de origen
(`app.enableCors()` sin opciones, `main.ts:32`). El body parser de Express se reemplaza
manualmente (`main.ts:14-22`) para poder capturar `req.rawBody` crudo, requerido por la
verificación HMAC de los webhooks de pasarela de pago — **mismo mecanismo que deberá reutilizar
cualquier webhook nuevo de WhatsApp/IA** (ver §8).

## 2. Autenticación y roles

**Existe.**

- `POST /auth/login` (`auth/auth.controller.ts:11-15`) — público, body `{ email, password,
  agenciaSlug? }`. `AuthService.login` (`auth/auth.service.ts:16-87`) resuelve la agencia por
  `subdominio` si se envía `agenciaSlug`; si no, prueba la contraseña contra todos los usuarios
  activos con ese email en cualquier agencia activa (el email es único por agencia, no
  globalmente — `@@unique([agenciaId, email])`).
- JWT firmado con `JWT_SECRET`, payload `{ sub: usuarioId, agenciaId, rol, email }`
  (`auth.service.ts:66-71`), expira según `JWT_EXPIRES_IN` (`.env`, default `8h`).
- `JwtAuthGuard` (`common/guards/jwt-auth.guard.ts`) solo valida el JWT. `JwtStrategy`
  (`auth/strategies/jwt.strategy.ts:24-43`) re-verifica en cada petición que el usuario exista y
  esté `ACTIVO` en BD (no basta con que el JWT no haya expirado).
- `Rol` es una tabla (`schema.prisma:130-137`, `nombre` único + `permisos: Json`), no un enum fijo.
  Roles reales vistos en seed/código: `admin`, `vendedor`, `operacion`, `finanzas`,
  `catalogo_web` (rol interno restringido usado solo por el catálogo público del Front Office de
  Guatetur para crear cotizaciones en nombre de clientes anónimos — `cotizaciones.service.ts:230-238`).
- `RolesGuard` + `@Roles(...)` (`common/guards/roles.guard.ts`, `common/decorators/roles.decorator.ts`)
  — autorización por rol a nivel de endpoint. Además existe `assertPermiso(user, pagina, accion)`
  (`common/utils/permisos.util.ts`, usado en `servicios.controller.ts:26,36`) para permisos finos
  por página (`Usuario.permisos: Json`, acciones `leer|escribir|eliminar`).
- **No existe ningún mecanismo de API key / cuenta de servicio.** Toda integración externa debe
  autenticarse como un usuario humano (email+password) y recibir un JWT de sesión normal. Esto es
  un **gap crítico** frente a la Sección 7 del encargo ("credenciales independientes por agente y
  agencia, mínimas y revocables") — ver propuesta en AI_INTEGRATION_PLAN.md.
- **No existe rate limiting** (`@nestjs/throttler` no está instalado en `backend/package.json`).
  No hay protección de fuerza bruta en `/auth/login`.

## 3. Aislamiento multi-agencia

**Existe y es consistente.** Todo modelo Prisma relevante tiene `agenciaId`; todo método de
servicio recibe `agenciaId` como primer parámetro y lo usa en el `where` (patrón reforzado por
`BaseCrudService<TDelegate>` — `mantenedores/common/base-crud.service.ts:13-43` — que inyecta
`agenciaId` en `create` y lo valida en `findOne`/`update`/`remove` antes de mutar). El
`agenciaId` **nunca viaja en el body de una petición**: siempre se deriva del JWT
(`@CurrentUser() user.agenciaId`). Esto es exactamente lo que pide la Sección 7 ("no confiar en
agencia enviada por el modelo") — ya está garantizado a nivel de API, un agente externo no puede
sobreescribirlo aunque lo intente.

Dentro de una misma agencia existe además visibilidad por vendedor
(`common/utils/visibilidad.util.ts`, función `resolverVendedorIdsPermitidos`, usada en
`cotizaciones.service.ts:99,116`): según el rol, un usuario puede ver solo sus propias
cotizaciones o las de todo su equipo. Relevante para `list_customer_quotes`/`get_quote_details`
si la integración se ejecuta a nombre de un vendedor en particular.

## 4. Catálogo (servicios, precios, monedas, horarios, puntos de salida)

**Existe, con huecos frente al contrato pedido en la Sección 4.**

- `GET /servicios` y `GET /servicios/:id` (`mantenedores/servicios/servicios.controller.ts:14-22`)
  — JWT requerido, sin filtro de rol salvo el caso `catalogo_web`:
  `ServiciosService.whereCatalogo(agenciaId, rol)` (`servicios.service.ts:37-42`) — si
  `rol === 'catalogo_web'` solo devuelve `estado: 'ACTIVO', estadoPublicacion: 'PUBLICO'`; cualquier
  otro rol ve todos los servicios de la agencia sin filtrar. **Búsqueda por texto implementada en
  Fase B** (2026-12-19, rama `feature/ai-integration-fase-b`, no desplegada): `q` en
  `GET /servicios` hace `contains` insensitive en `nombre`/`descripcion` o coincidencia exacta en
  `palabrasClave` (`ServiciosService.whereBusqueda`). Antes de esto el patrón era traer
  `GET /servicios?limit=500` completo y filtrar en el cliente/agente (ver
  `manual-agente-cotizaciones.md:96-97`), que sigue funcionando como fallback.
- Precio: `Servicio.precioBase` + `Servicio.monedaId` (`schema.prisma:498-545`). Fórmula real de
  cálculo de precio por línea de cotización
  (`cotizaciones.service.ts:210`): `precioUnitario = item.precioUnitario ?? precioBase * factor`,
  `factor = 1 + listaPrecio.porcentajeAdicional/100` (`cotizaciones.service.ts:220`). El
  `precioUnitario` queda **congelado** en el `CotizacionItem` al crearse — ediciones posteriores
  al servicio o a la lista de precios no alteran cotizaciones ya creadas.
- Moneda: `Moneda.tasaCambio` (`Decimal(10,4)`, default 1) relativa a la moneda principal de la
  agencia (`Moneda.esPrincipal`). Conversión real: `convertirMonto(monto, tasaOrigen, tasaDestino)`
  (`common/utils/reserva-montos.util.ts:143-145`) = `(monto * tasaDestino) / tasaOrigen`. **El
  backend nunca convierte el `precioUnitario` de una línea a otra moneda**: cada línea se guarda y
  se cobra en la moneda propia del servicio; la conversión solo es para presentar un total
  consolidado en una moneda común. Esto confirma literalmente la instrucción del encargo "no
  convertir monedas ni asumir simetría de rutas".
- Impuestos: `Impuesto.porcentaje` + `aplicaA: SERVICIO|RESERVA` (`schema.prisma:778-792`),
  cálculo en `calcularMontoImpuesto(porcentaje, monto)` (`reserva-montos.util.ts:201`).
- Duración: `Servicio.duracionMin` (existe). **Horario de salida** (hora concreta del día) **no
  existe en el catálogo del servicio** — solo existe `ItinerarioServicio.horaInicio/horaFin`
  (string `"HH:mm"`, `schema.prisma:641-685`), que se define recién cuando el servicio ya forma
  parte de una reserva/itinerario, no al consultar el catálogo. Un GPT/OpenClaw que responda "a
  qué hora sale el tour" **no tiene de dónde leerlo hoy** salvo que se agregue un campo o relación
  al catálogo — ver AI_INTEGRATION_PLAN.md, gap a resolver con el usuario antes de prometer esta
  función.
- Punto de recogida: `PuntoRecogida` (`nombre`, `direccion`, `lat/lng`, `referencia`,
  `schema.prisma:736-755`), referenciado opcionalmente desde `Servicio.puntoRecogidaId` y desde
  `ItinerarioServicio.puntoRecogidaId`. Existe, pero **no hay campo estructurado de
  inclusiones/exclusiones** (lo que trae/no trae el tour): hoy vive libre dentro de
  `Servicio.descripcion` (texto), no en campos separados. `get_service_details` tendrá que
  devolver ese texto tal cual, sin poder garantizar que esté estructurado en "inclusiones" vs.
  "exclusiones" por separado.
- **Disponibilidad/capacidad: no existe.** `Servicio.capacidadMax` y `Vehiculo.capacidad` existen
  en el esquema (`schema.prisma`) pero **no se validan contra ninguna reserva en ningún lugar del
  código** (confirmado por búsqueda exhaustiva). No hay tabla de cupos, bloqueos de fecha ni
  conteo de pasajeros ya reservados por servicio/fecha. Cualquier `get_availability` debe
  devolver `"desconocido"` siempre hasta que se construya esta validación — exactamente lo que
  pide la Sección 4 ("si no existe fuente fiable, devolver desconocido"); no se puede devolver
  `"disponible"` real hoy.
- Políticas de reserva (`get_booking_policies`): **no existe un endpoint ni modelo de "políticas"
  explícito.** Las reglas de anticipo/saldo viven como lógica de negocio dentro de
  `LinksPagoService.calcularAbonoAutomatico` (`finanzas/links-pago/links-pago.service.ts:149-228`):
  abono = 30% del total si el total en moneda principal supera Q100, 50% si es igual o menor; **no
  se permite abono parcial** (se exige 100%) si falta un día o menos para
  `Reserva.fechaServicioInicio`, o si el total es menor a Q500
  (`links-pago.service.ts:232-238`). **Confirmado por el usuario (2026-12-19): la regla vigente
  del negocio es la simple del encargo — 30% de anticipo habitual; 100% si la fecha de servicio
  es el mismo día o un día antes.** El umbral de 50% para montos ≤Q100 y el piso de Q500 del
  código actual **no reflejan la política vigente** y quedan identificados como una
  inconsistencia de código a corregir (ver §11, punto 9, y `AI_INTEGRATION_PLAN.md` G5) — la
  corrección de `calcularAbonoAutomatico` en sí requiere autorización explícita por separado,
  al ser un cambio de lógica de pagos y no solo de documentación/integración IA.

## 5. Clientes

**Existe como CRUD genérico, sin las funciones que pide el encargo.**

- `ClientesController`/`ClientesService` (`comercial/clientes/clientes.controller.ts`,
  `clientes.service.ts`) — `ClientesService extends BaseCrudService` **sin ninguna lógica
  propia**: cero validación de DTO (`Record<string, unknown>` en el body), cero deduplicación por
  teléfono/nombre, cero endpoint de búsqueda.
- `Cliente.telefono` y `Cliente.documento` existen como campos (`schema.prisma:329-351`) pero no
  están indexados para búsqueda ni son únicos. **No existe `find_customer`**: no hay ruta
  `GET /clientes?telefono=...` ni ninguna forma de buscar por teléfono normalizado. Debe
  construirse — ver AI_INTEGRATION_PLAN.md.
- **No existe deduplicación al crear un cliente.** `create_customer` tal como lo pide la Sección 4
  ("solo si es necesario y autorizado, deduplicación") no tiene soporte hoy: `POST /clientes` crea
  un registro nuevo sin chequear si ya existe uno con el mismo teléfono.
- Caso especial: `resolverClientePropio` (`cotizaciones.service.ts:137-145`) no es deduplicación de
  clientes del negocio — es un mecanismo distinto: crea/reutiliza un `Cliente` "espejo" ligado al
  propio vendedor (`Cliente.usuarioId`) para que una cotización siempre tenga un `clienteId`
  aunque el cliente final no esté registrado como entidad propia.

## 6. Cotizaciones (módulo central, el más maduro)

**Existe completo.** Documentado en detalle en API_DOCUMENTATION.md con ejemplos reales
anonimizados. Resumen de endpoints (`comercial/cotizaciones/cotizaciones.controller.ts:1-68`):

| Método y ruta | Roles | Servicio |
|---|---|---|
| `GET /cotizaciones` | cualquier autenticado | `findAll` (paginado, filtros) |
| `GET /cotizaciones/:id` | cualquier autenticado | `findOne` |
| `GET /cotizaciones/:id/enlace` | admin, vendedor | `generarEnlacePublico` |
| `POST /cotizaciones` | admin, vendedor, catalogo_web | `create` |
| `PATCH /cotizaciones/:id` | admin, vendedor | `actualizar` |
| `PATCH /cotizaciones/:id/cancelar` | admin, vendedor | `cancelar` |
| `PATCH /cotizaciones/:id/confirmar` | admin, vendedor | `confirmar` |
| `DELETE /cotizaciones/:id` | admin, vendedor | `eliminar` |
| `GET /cotizacion-cliente/publico/:token` | público (sin guard) | `cotizacionPublica` |
| `POST /cotizacion-cliente/publico/:token/confirmar` | público (sin guard) | `confirmarPublica` |

Puntos clave para el contrato de herramientas (§6 del encargo):

- `estado: PENDIENTE|CONFIRMADA|CANCELADA` (`schema.prisma:198-202`). Solo se puede `actualizar`
  mientras está `PENDIENTE` (`cotizaciones.service.ts:275-277`).
- `confirmar` transforma la cotización en una `Reserva` real de `tipo: MULTIPLE`
  (`cotizaciones.service.ts:454-529`), reutilizando `ReservasService.create` (no duplica lógica de
  voucher/itinerario), y genera automáticamente 2 `LinkPago` (abono + 100%, ver §4) vía
  `LinksPagoService.generarAutomaticos` — si falla, no bloquea la confirmación, deja aviso en el
  historial de la reserva (`cotizaciones.service.ts:515-526`).
- Una cotización confirmada **no vuelve a `PENDIENTE`**; no existe "editar una cotización ya
  confirmada" — coincide con la regla del encargo de no modificar/duplicar servicios de una
  cotización existente.
- `create` (`POST /cotizaciones`) **no requiere `clienteId` en el body**: resuelve/crea
  automáticamente el "cliente propio" del vendedor autenticado (§5). El `vendedorId` siempre es el
  usuario autenticado — nunca viajero asignable por body.
- El enlace público (`generarEnlacePublico`, `cotizaciones.service.ts:536-561`) usa un token
  HMAC-SHA256 autoverificable (`common/utils/enlace-cotizacion-token.util.ts`, 90 días de validez,
  payload `{ cotizacionId, agenciaId, exp }`, **no persistido en BD** — siempre refleja el estado
  actual) y lo acorta con `LinksCortosService.acortar` (`links-cortos/links-cortos.service.ts`),
  que genera un código de 7 caracteres evitando ambigüedades visuales. **Esta es la única fuente
  legítima de `get_quote_link`** — nunca debe construirse la URL manualmente desde el modelo, tal
  como exige el encargo.

## 7. WhatsApp — no existe integración de backend

Búsqueda exhaustiva (`wa.me`, `whatsapp`, `twilio`, `webhook` + términos relacionados) en todo el
repo. **Único resultado**: enlaces `https://wa.me/${telefono}?text=...` generados en el frontend,
que simplemente abren WhatsApp Web/App manualmente —
`frontend/src/app/(app)/cotizaciones/[id]/page.tsx:385-387` y
`frontend/src/app/(app)/reservas/[id]/page.tsx:525,647`. No hay SDK, API, webhook entrante,
número de negocio ni envío automatizado de ningún tipo. `backend/package.json` y
`frontend/package.json` no tienen ninguna dependencia de mensajería (`twilio`,
`whatsapp-web.js`, etc.).

**Todo el Protocolo WhatsApp de la Sección 6 del encargo debe construirse desde cero.** No hay
nada que "reutilizar" aquí porque no existe lógica previa — solo se puede reutilizar el *resto* del
sistema (cotizaciones, clientes, pagos) desde ese nuevo componente.

## 8. IA / chatbot / conversación / asignación de operador — no existe nada

Búsqueda exhaustiva de `Conversation`, `Chat`, `Message`, `operador`, `asignacion`, `bloqueo`,
`handoff` en `schema.prisma` y en todo `backend/src`: **cero resultados relevantes**. No hay
modelo de conversación, no hay estado de "humano activo"/"IA bloqueada", no hay tabla de
asignación de operador a un cliente o cotización, no hay registro de "ya se saludó a este
contacto". Todo lo que pide la Sección 6 (`get_conversation_status`, lógica de "Orlando",
silencio si hay humano activo, bloqueo transaccional) **requiere nuevos modelos y endpoints**,
documentados como propuesta en AI_INTEGRATION_PLAN.md — no como algo que ya exista parcialmente.

Lo único reutilizable como **patrón arquitectónico de referencia** (no de dominio) es el webhook
de pasarelas de pago:

- `POST /webhooks/pasarelas-pago/:pasarelaPagoId` (`finanzas/links-pago/links-pago-webhook.controller.ts`)
  — público (sin `JwtAuthGuard`), valida firma HMAC-SHA256 (`procesarWebhook`, esquema Svix:
  cabeceras `svix-id`/`svix-timestamp`/`svix-signature`), usa el `rawBody` capturado en `main.ts`
  para verificar el hash exacto de bytes recibidos (no el JSON ya parseado). Procesa la
  confirmación de pago de forma transaccional. **Este es el patrón a imitar** para un futuro
  webhook de WhatsApp/proveedor de mensajería.
- `PasarelaProvider` + registro (`mantenedores/pasarelas-pago/providers/pasarela-provider.interface.ts`,
  `registry.ts`) — patrón de adaptador extensible, aplicable si en el futuro se integran varios
  proveedores de mensajería o varios agentes de IA.

## 9. Auditoría y trazabilidad

**Existe y es automática.** `LogActividad` (`schema.prisma:303-323`, índice
`[agenciaId, createdAt]`) + `LogActividadInterceptor` captura toda petición HTTP (excepto
`AuthController`/`LogsController`) e infiere `modulo` del nombre del controller y `accion`
(`LOGIN|BUSCAR|CREAR|MODIFICAR|ELIMINAR`) del método HTTP. `LogsService.registrar()` nunca lanza
error (`.catch(() => null)`, fire-and-forget) — una integración nueva heredará esta auditoría
automáticamente en cuanto sus peticiones pasen por los controllers existentes, sin trabajo
adicional, siempre que use JWT real y no un bypass directo a Prisma.

## 10. Formato de errores real

`HttpExceptionFilter` (`common/filters/http-exception.filter.ts:8-32`) — toda excepción HTTP de
Nest (incluidas las de `class-validator`) se serializa como:

```json
{ "statusCode": 400, "timestamp": "2026-...", "message": "..." }
```

o, si el `message` interno de Nest es un objeto (como en errores de validación), se expande con
`...message` en el nivel raíz (incluye `error`, y `message` puede ser un array de strings de
`class-validator`). Las excepciones no-HTTP (errores internos no controlados) devuelven siempre
`500` con `"Error interno del servidor"` y se loguean en el servidor — nunca exponen el stack ni
el mensaje real al cliente.

## 11. Brechas críticas (resumen para el plan)

1. ~~No hay búsqueda de servicios por texto~~ **Resuelto en Fase B** (`q` en `GET /servicios`,
   rama `feature/ai-integration-fase-b`, no desplegada).
2. No hay disponibilidad/capacidad real → `get_availability` debe responder siempre "desconocido".
3. No hay horario de salida en el catálogo (solo en itinerario ya creado) → gap para
   `get_service_details`, a confirmar con el usuario.
4. No hay búsqueda de cliente por teléfono ni deduplicación → falta para `find_customer`/`create_customer`.
5. No hay modelo de conversación/operador/bloqueo de IA → falta completo para
   `get_conversation_status`/`request_human_handoff`/protocolo "Orlando".
6. No hay integración WhatsApp de ningún tipo → falta completo.
7. No hay API key / cuenta de servicio para integraciones externas → riesgo de seguridad si se
   usa un JWT humano de larga vida para OpenClaw/GPT.
8. No hay rate limiting → riesgo de fuerza bruta/abuso si se expone cualquier endpoint a un
   agente autónomo.
9. La regla real de anticipo en código (30%/50% + piso de Q500 + bloqueo día-antes) **no
   coincide con la política vigente confirmada por el usuario** (30% habitual / 100% si el
   servicio es el mismo día o un día antes, sin umbral de 50% ni piso de Q500) →
   `calcularAbonoAutomatico` queda identificado como un bug/desfase de lógica de negocio a
   corregir en una fase separada, con autorización explícita antes de tocar
   `links-pago.service.ts`.

## 12. Preguntas pendientes para el usuario

- ~~¿La regla de anticipo vigente es la del código (30%/50% + Q500 + bloqueo día-antes) o se debe
  ajustar el código a la regla descrita en el encargo?~~ **Respondida (2026-12-19): vigente es
  30% habitual / 100% mismo día o un día antes.** Pendiente solo decidir cuándo autorizar la
  corrección de `calcularAbonoAutomatico` para que el código coincida (ver §11.9).
- ¿El horario de salida de cada servicio (para responder "a qué hora sale") debe agregarse como
  campo nuevo en `Servicio`, o se prefiere que viva solo en plantillas de itinerario?
- ¿Quién es "Orlando" en términos de `usuarioId` real, para poder implementar la asignación por ID
  interno verificado en vez de por nombre en texto libre?
- ¿Existe ya una cuenta/número de WhatsApp Business o pasarela de mensajería elegida (ej. Twilio,
  WhatsApp Cloud API, Meta directo), o es una decisión abierta para esta integración?
