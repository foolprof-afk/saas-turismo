# API_DOCUMENTATION.md — Contratos reales (base para OpenClaw / GPT)

> Solo documenta endpoints que existen hoy en `backend/src`. Donde el encargo pide una función que
> no existe, se marca explícitamente **[PROPUESTO — no implementado]** y se detalla en
> AI_INTEGRATION_PLAN.md. Todos los ejemplos usan datos sintéticos (nombres, teléfonos e IDs
> inventados).

## Convenciones generales

- **Base URL**: sin prefijo `/api` — rutas en la raíz. Producción: `https://turismoasociados.online`
  (proxy al backend NestJS). Puerto de desarrollo: `http://localhost:3000`.
- **Autenticación**: `Authorization: Bearer <JWT>` en todo endpoint protegido. No existe API key.
- **Multi-tenant**: `agenciaId` nunca va en el body/query — se deriva siempre del JWT del usuario.
- **Content-Type**: `application/json` en request y response.
- **Errores**: formato uniforme vía `HttpExceptionFilter`:
  ```json
  { "statusCode": 400, "timestamp": "2026-12-08T10:00:00.000Z", "message": "Cotización no encontrada" }
  ```
  En errores de validación (`class-validator`), `message` puede ser un array:
  ```json
  { "statusCode": 400, "timestamp": "...", "message": ["cantidadPersonas must be a positive number"], "error": "Bad Request" }
  ```
- Códigos usados: `400` (validación/regla de negocio), `401` (sin token / token inválido o
  expirado / usuario inactivo), `403` (rol o visibilidad insuficiente), `404` (no existe o no
  pertenece a la agencia del usuario — **nunca distingue "no existe" de "existe en otra
  agencia"**, para no filtrar información entre agencias).

---

## 1. Auth

### `POST /auth/login`
Público. Body:
```json
{ "email": "vendedor@guatetur.com", "password": "********", "agenciaSlug": "guatetur" }
```
`agenciaSlug` es opcional (desambigua si el email existe en más de una agencia).

Respuesta `200`:
```json
{
  "accessToken": "eyJ...",
  "usuario": {
    "id": "usr_a1b2c3",
    "nombre": "Vendedor Demo",
    "email": "vendedor@guatetur.com",
    "rol": "vendedor",
    "agenciaId": "ag_guatetur01",
    "clienteId": null,
    "permisos": {},
    "agenciaEsPlataforma": false,
    "agenciaSlug": "guatetur"
  }
}
```
Errores: `401 Credenciales inválidas`.

---

## 2. Catálogo de servicios

### `GET /servicios?limit=500&skip=0`
JWT requerido. Sin filtro de texto (no existe); trae hasta `limit` servicios de la agencia.
Si el usuario tiene rol `catalogo_web`, solo ve `estado=ACTIVO` y `estadoPublicacion=PUBLICO`;
cualquier otro rol ve todos los servicios de la agencia sin filtrar.

Respuesta `200` (array plano, no `{ items, total }`):
```json
[
  {
    "id": "svc_pacaya01",
    "nombre": "Tour Volcán Pacaya Nocturno",
    "descripcion": "Incluye transporte, guía bilingüe y entrada al parque. No incluye alimentos.",
    "precioBase": "450.00",
    "precioCosto": "300.00",
    "monedaId": "mon_gtq",
    "moneda": { "id": "mon_gtq", "codigo": "GTQ", "simbolo": "Q", "tasaCambio": "1.0000", "esPrincipal": true },
    "duracionMin": 240,
    "capacidadMax": 15,
    "estado": "ACTIVO",
    "estadoPublicacion": "PUBLICO",
    "palabrasClave": ["#pacaya", "#volcan", "#nocturno"],
    "proveedorId": "prov_xyz",
    "proveedor": { "id": "prov_xyz", "nombre": "Transportes Demo", "contacto": "Juan", "telefono": "+502 5555-0001" },
    "tipoServicioId": "tip_tour",
    "tipoServicio": { "id": "tip_tour", "nombre": "Tour" },
    "rutaId": null,
    "puntoRecogidaId": "pr_antigua",
    "impuestos": [],
    "asociaciones": []
  }
]
```
**Nota importante**: `capacidadMax` existe en el modelo pero no refleja cupos ya vendidos — no es
disponibilidad real (ver AUDIT.md §4). `duracionMin` es la única señal de duración; no hay hora
de salida en este nivel.

### `GET /servicios/:id`
Igual estructura que el elemento anterior, un solo objeto. `404` si no existe o no pertenece a la
agencia (o, con rol `catalogo_web`, si no está `ACTIVO`+`PUBLICO`).

### `search_services` **[IMPLEMENTADO — Fase B, no desplegado]**
`GET /servicios?q=...` ahora acepta búsqueda libre case-insensitive en `nombre`/`descripcion`, o
coincidencia exacta de un elemento de `palabrasClave` (gap G1, `ServiciosService.whereBusqueda`,
rama `feature/ai-integration-fase-b`). Antes se resolvía filtrando en el cliente/agente el array
completo de `GET /servicios` (patrón documentado en `manual-agente-cotizaciones.md`); ese patrón
sigue funcionando como fallback si `q` no se usa.

### `get_service_price` (simulación) **[IMPLEMENTADO — Fase B, no desplegado]**
`POST /cotizaciones/simular` calcula el precio de una posible cotización sin crear ningún
registro, reutilizando `resolverListaPrecio`/`resolverMoneda`/`construirItems` —la misma fórmula
que usa `POST /cotizaciones` real, no una copia. Devuelve el desglose por línea y un total
consolidado en la moneda solicitada (o la principal de la agencia si no se especifica).

### `get_availability` **[NO HAY FUENTE CONFIABLE]**
No existe ningún endpoint ni lógica de disponibilidad/cupo. Cualquier herramienta que se exponga
con este nombre debe devolver siempre `"desconocido"` hasta que se implemente la validación de
capacidad (ver AUDIT.md §4, AI_INTEGRATION_PLAN.md).

### `get_booking_policies` **[NO ESTRUCTURADO — lógica embebida]**
No hay endpoint de "políticas". El código actual en `LinksPagoService.calcularAbonoAutomatico`
calcula abono = 30% del total (en moneda principal de la agencia) si el total supera Q100, 50%
si es igual o menor; exige 100% (no permite parcial) si falta un día o menos para la fecha de
servicio, o si el total es menor a Q500. **Confirmado por el usuario (2026-12-19): la política
vigente del negocio es la simple — 30% de anticipo habitual; 100% si el servicio es el mismo día
o un día antes**, sin el umbral de 50% ni el piso de Q500. El código actual está desfasado
respecto a esta política y debe corregirse (gap G5 en `AI_INTEGRATION_PLAN.md`); hasta que se
corrija, `get_booking_policies` no debe citar el porcentaje tal cual lo devuelve el código.

---

## 3. Clientes

### `GET /clientes?skip=0&limit=20`
JWT requerido. CRUD genérico (`BaseCrudService`), sin filtros de búsqueda.
```json
{ "items": [ { "id": "cli_001", "agenciaId": "ag_guatetur01", "nombre": "María Pérez", "telefono": "+502 5555-1234", "email": null, "documento": null } ], "total": 1 }
```
> **Nota**: a diferencia de `cotizaciones`, el `BaseCrudService.findAll` genérico no devuelve
> `{ items, total }` sino un array plano — ver `base-crud.service.ts:13-20`. Confirmar el shape
> real contra el entorno de pruebas antes de consumirlo desde un agente (no se ejecutó una
> llamada real contra la API en esta auditoría de solo lectura de código).

### `GET /clientes/:id`, `POST /clientes`, `PUT /clientes/:id`, `DELETE /clientes/:id`
CRUD genérico, body `Record<string, unknown>` sin DTO de validación. **No hay endpoint de
búsqueda por teléfono ni deduplicación** — ver `find_customer` en AI_INTEGRATION_PLAN.md.

---

## 4. Cotizaciones

### `GET /cotizaciones?estado=&q=&vendedorId=&clienteId=&fechaInicio=&fechaFin=&sortBy=&sortDir=&page=1&limit=20`
Cualquier usuario autenticado (visibilidad restringida por vendedor según rol). `q` hace match
contra código de cotización, nombre del pasajero responsable o teléfono — tiene prioridad
absoluta sobre el resto de filtros si se envía.

Respuesta `200`:
```json
{
  "items": [
    {
      "id": "cot_9f8e7d",
      "codigoCotizacion": "COT-9F8E7D21",
      "estado": "PENDIENTE",
      "cantidadPersonas": 2,
      "pasajeroResponsable": "Carlos López",
      "telefonoResponsable": "+502 5555-9876",
      "fechaServicio": "2026-12-20T00:00:00.000Z",
      "cliente": { "id": "cli_001", "nombre": "Carlos López" },
      "vendedor": { "id": "usr_a1b2c3", "nombre": "Vendedor Demo" },
      "moneda": { "codigo": "GTQ", "simbolo": "Q" },
      "items": [
        { "id": "ci_1", "servicioId": "svc_pacaya01", "servicio": { "nombre": "Tour Volcán Pacaya Nocturno" }, "fecha": "2026-12-20T00:00:00.000Z", "cantidad": 2, "precioUnitario": "450.00", "moneda": { "codigo": "GTQ" } }
      ],
      "reserva": null,
      "historial": [ { "descripcion": "Se creó la cotización", "fecha": "2026-12-08T09:00:00.000Z", "usuario": { "nombre": "Vendedor Demo" } } ]
    }
  ],
  "total": 1
}
```

### `GET /cotizaciones/:id`
Igual objeto individual, incluye además `agencia: { logoUrl, nombre }`.

### `POST /cotizaciones`
Roles: `admin`, `vendedor`, `catalogo_web`. Body (ver `CreateCotizacionDto`):
```json
{
  "cantidadPersonas": 2,
  "pasajeroResponsable": "Carlos López",
  "telefonoResponsable": "+502 5555-9876",
  "documentoResponsable": "0000000000000",
  "emailResponsable": "carlos@example.com",
  "fechaServicio": "2026-12-20",
  "notas": "Pide guía en inglés",
  "listaPrecioId": null,
  "monedaId": null,
  "items": [
    { "servicioId": "svc_pacaya01", "fecha": "2026-12-20", "cantidad": 2 }
  ]
}
```
Reglas: `items` mínimo 1; `fecha`/`precioUnitario`/`cantidad` por ítem son opcionales (caen a
`fechaServicio`, `precioBase*factor`, `cantidadPersonas` respectivamente). `emailResponsable` es
obligatorio solo si `rol === 'catalogo_web'` (autoservicio web); opcional en Back Office. El
`clienteId` **no se envía** — se resuelve automáticamente al "cliente propio" del vendedor
autenticado. El `vendedorId` es siempre el usuario del JWT.

Respuesta `201`: objeto `Cotizacion` completo igual al de `findOne`, `estado: "PENDIENTE"`.

Errores: `404 Servicio no encontrado: <id>` (si algún `servicioId` no existe o es de otra
agencia), `400` de validación (`class-validator`), `404 Lista de precio no encontrada`,
`403 No tienes acceso a esa lista de precios`, `404 Moneda no encontrada`.

### `PATCH /cotizaciones/:id`
Roles: `admin`, `vendedor`. Solo permitido si `estado === 'PENDIENTE'`
(`400 Solo se pueden modificar cotizaciones pendientes`). Mismos campos que `create`, todos
opcionales salvo que se reenvíe `items` (si se envía, reemplaza por completo los existentes, min.
1 elemento). Registra en el historial cada línea agregada/quitada y cada cambio de fecha/precio.

### `PATCH /cotizaciones/:id/cancelar`
Roles: `admin`, `vendedor`. `estado → CANCELADA`. No valida estado previo (se puede cancelar una
ya cancelada sin error).

### `PATCH /cotizaciones/:id/confirmar`
Roles: `admin`, `vendedor`. Errores: `400 No se puede confirmar una cotización cancelada`,
`400 Esta cotización ya fue confirmada`, `400 La cotización no tiene servicios`. Éxito: crea una
`Reserva` tipo `MULTIPLE`, pasa `estado → CONFIRMADA`, fija `reservaId`, genera automáticamente
hasta 2 `LinkPago` (no bloquea si falla). Respuesta: objeto `Cotizacion` actualizado, incluye
`reserva: { id, codigoReserva }`.

### `DELETE /cotizaciones/:id`
Roles: `admin`, `vendedor`. Error `400 No se puede eliminar una cotización que ya se convirtió en
reserva` si `reservaId` no es null.

### `GET /cotizaciones/:id/enlace`
Roles: `admin`, `vendedor`. Respuesta `200`:
```json
{ "url": "https://turismoasociados.online/l/aB3dE9f", "titulo": "Carlos López +502 5555-9876 COT-9F8E7D21" }
```
Válido 90 días; token autoverificable HMAC, no persistido — siempre refleja el estado actual de la
cotización. **Esta es la única fuente legítima de `get_quote_link`.**

### `GET /cotizacion-cliente/publico/:token`
Público (sin JWT). Devuelve la misma estructura de `Cotizacion` + `urlReserva` (si ya existe una
reserva confirmada asociada). `401 Enlace inválido` / `401 Enlace expirado` si el token no
verifica o venció.

### `POST /cotizacion-cliente/publico/:token/confirmar`
Público. Body `{ "aceptaCondiciones": true }`. `400 Debes aceptar las condiciones de reserva para
confirmar` si es `false`/ausente. Captura IP y user-agent del request como evidencia, confirma
igual que `PATCH /cotizaciones/:id/confirmar`.

---

## 5. Monedas

### `GET /monedas`, `GET /monedas/:id`, `POST /monedas`, `PUT /monedas/:id`, `DELETE /monedas/:id`
CRUD genérico (`BaseCrudController`/`BaseCrudService`), JWT requerido.
```json
{ "id": "mon_gtq", "codigo": "GTQ", "simbolo": "Q", "tasaCambio": "1.0000", "esPrincipal": true }
```

---

## 6. Itinerarios / operación (referencia para contacto de responsable)

### `GET /itinerarios?fechaDesde=&fechaHasta=&usuarioIds=&servicio=`
JWT requerido. Devuelve servicios programados de reservas `CONFIRMADA` con al menos un pago
registrado, en el rango de fechas. Cada item incluye `responsableNombre`/`responsableTelefono`
resuelto por prioridad: proveedor de la orden de servicio emitida → guía asignado → proveedor del
vehículo asignado. Útil como referencia de patrón de resolución de "a quién contactar", pero no
es un endpoint pensado para el GPT/OpenClaw de Guatetur (es de operación interna, no de
cotizaciones/clientes).

---

## 7. Herramientas del contrato funcional (Sección 4 del encargo) — estado real

| Herramienta | Estado | Mapeo real |
|---|---|---|
| `search_services` | **Implementado (Fase B, no desplegado)** | `GET /servicios?q=...`, server-side. |
| `get_service_details` | **Existe parcial** | `GET /servicios/:id`. Sin horario de salida estructurado; inclusiones/exclusiones solo en `descripcion` libre. |
| `get_service_price` | **Existe (parcial) + simulación implementada (Fase B, no desplegado)** | `precioBase` de `GET /servicios/:id` para un precio simple; `POST /cotizaciones/simular` para el total real con factor de lista de precios, sin crear la cotización. |
| `get_availability` | **Falta** | Sin fuente — responder siempre "desconocido". |
| `get_booking_policies` | **Falta (no estructurado)** | Lógica embebida en `LinksPagoService`, sin endpoint. |
| `find_customer` | **Falta** | Sin búsqueda por teléfono en `clientes`. |
| `get_conversation_status` | **Falta completo** | Sin modelo de conversación/operador. |
| `list_customer_quotes` / `get_quote_details` | **Existe** | `GET /cotizaciones?clienteId=` / `GET /cotizaciones/:id`. |
| `create_customer` | **Existe sin dedupe** | `POST /clientes`, sin validación de duplicados. |
| `create_quote` | **Existe** | `POST /cotizaciones`. |
| `get_quote_link` | **Existe** | `GET /cotizaciones/:id/enlace`. |
| `request_human_handoff` | **Falta completo** | Sin modelo de asignación/bloqueo de operador. |
