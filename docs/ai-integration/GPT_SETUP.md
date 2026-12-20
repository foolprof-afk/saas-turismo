# GPT_SETUP.md — Configuración del asistente GPT (Fase B, solo lectura)

> Verificado contra documentación oficial de OpenAI (diciembre 2026, ver fuentes al final). No se
> asume que la cuenta del usuario tenga el plan necesario — confirmarlo antes de empezar.

## 1. Requisitos previos

- Un plan de ChatGPT que permita crear/publicar GPTs personalizados con Actions: **Plus, Team,
  Enterprise o un workspace Business/Edu con el permiso habilitado**. Los GPT Actions **no están
  disponibles en modo Pro** ni en cuentas Free. Confirmar el plan actual del usuario antes de
  continuar — si no califica, usar la alternativa de la Sección 5.
- Un usuario de backend dedicado, de solo lectura, rol `catalogo_web` (ya existe este rol en el
  sistema — ver AUDIT.md §2), creado en la agencia de Guatetur. Este usuario **no debe tener
  permisos de escritura** en ningún mantenedor.
- El archivo `openapi-gpt-readonly.yaml` de esta carpeta, con el `servers.url` apuntando a
  `https://turismoasociados.online`.

## 2. Mecanismo de autenticación disponible

GPT Actions soporta tres tipos de autenticación: `None`, `API Key` (Basic/Bearer/Custom header) y
`OAuth`. El sistema actual **no tiene OAuth ni API keys reales** (ver AUDIT.md §2) — solo JWT de
sesión. La opción compatible es:

- Tipo de autenticación en el GPT: **API Key**, formato **Bearer**.
- Valor: el `accessToken` (JWT) obtenido de `POST /auth/login` con el usuario dedicado
  `catalogo_web`.
- **Limitación real**: este JWT expira según `JWT_EXPIRES_IN` (`.env`, normalmente `8h`) y no hay
  refresh token. Un GPT Action no puede re-autenticarse solo. Mitigación recomendada antes de
  producción: aumentar la expiración solo para este usuario dedicado (requiere cambio de código,
  no de configuración) o rotar el token manualmente de forma periódica — decidir con el usuario.

## 3. Pasos de configuración

1. En ChatGPT → crear GPT → pestaña "Configure".
2. Pegar el contenido de `GPT_INSTRUCTIONS.md` en el campo de instrucciones del GPT.
3. En "Actions" → "Create new action" → pegar el contenido de `openapi-gpt-readonly.yaml`.
4. Configurar autenticación: **API Key**, tipo **Bearer**, pegar el JWT del usuario
   `catalogo_web` obtenido manualmente (no se automatiza el login desde el GPT en esta fase).
5. Probar en el panel "Preview": pedir "cuánto cuesta el tour a Pacaya para 2 personas" y
   confirmar que la respuesta usa `GET /servicios?q=Pacaya` (búsqueda, implementada en Fase B)
   para encontrar el servicio y `POST /cotizaciones/simular` (también Fase B) para el precio
   real con cantidad de personas — nunca datos inventados.
6. Verificar en el workspace que el dominio `turismoasociados.online` esté permitido en la lista
   de dominios de Actions (algunos workspaces restringen por allowlist — si no está permitido, el
   Action no ejecuta).
7. No publicar el GPT públicamente hasta validar el TEST_PLAN.md correspondiente a Fase B.

## 4. Prueba de conexión

```
curl -s https://turismoasociados.online/servicios \
  -H "Authorization: Bearer <JWT_DEL_USUARIO_CATALOGO_WEB>" | head -c 500
```
Debe devolver un array JSON de servicios (no un 401/403). Si devuelve `401`, el JWT expiró o el
usuario no está `ACTIVO`; si devuelve `403` en algún endpoint de escritura, es el comportamiento
esperado para este usuario de solo lectura.

## 5. Alternativa si la cuenta no permite Actions/importación directa

Si el plan de OpenAI del usuario no permite crear GPTs con Actions, la alternativa es construir un
asistente propio usando la API de OpenAI (Chat Completions / Responses API con "function calling")
desde un endpoint del propio BackOffice (ej. `backend/src/modules/asistente/` nuevo), que:

- Expone las mismas funciones de `openapi-gpt-readonly.yaml` como "tools" de function calling.
- Se autentica contra el propio backend con el JWT del usuario `catalogo_web` guardado como
  variable de entorno del servidor (`OPENAI_API_KEY`, nunca expuesto al navegador).
- Se renderiza como un widget de chat dentro del BackOffice, no como un GPT público de ChatGPT.

Esta alternativa requiere nuevo código (Fase B/C) y está fuera del alcance de "solo
configuración" de este documento — se detalla como tarea en AI_INTEGRATION_PLAN.md si el usuario
confirma que la necesita.

## Fuentes consultadas

- [Configuring actions in GPTs](https://help.openai.com/en/articles/9442513-configuring-actions-in-gpts)
- [Creating a GPT](https://help.openai.com/en/articles/8554397-creating-a-gpt)
- [Getting started with GPT Actions](https://developers.openai.com/api/docs/actions/getting-started)
