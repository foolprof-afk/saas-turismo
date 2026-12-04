"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api, ApiError } from "@/lib/api";
import { formatFecha, formatFechaCorta } from "@/lib/fecha";
import { formatMonto } from "@/lib/moneda";
import { descargarCsv } from "@/lib/csv";

interface Opcion {
  id: string;
  nombre: string;
}

interface OrdenServicioItem {
  cantidad: number;
  precioCosto: string;
  fechaServicio: string;
  moneda: { codigo: string; simbolo: string };
}

interface OrdenServicio {
  id: string;
  codigoOrden: string;
  estado: string;
  fechaEmision: string;
  notas: string | null;
  proveedor: { nombre: string };
  items: OrdenServicioItem[];
}

interface TotalPorMoneda {
  codigo: string;
  simbolo: string;
  total: number;
}

interface TotalesOrdenes {
  porEstado: { estado: string; porMoneda: TotalPorMoneda[] }[];
  general: TotalPorMoneda[];
}

interface RespuestaOrdenes {
  data: OrdenServicio[];
  total: number;
  totales: TotalesOrdenes;
}

// OrdenServicio no referencia a Reserva/Pasajero directamente; cuando la orden se generó a
// partir de una reserva, el pasajero queda precargado en "notas" como "Pasajero: ...".
function extraerPasajero(notas: string | null): string | null {
  if (!notas) return null;
  const match = notas.match(/Pasajero:\s*([^|]+)/);
  return match ? match[1].trim() : null;
}

function totalOrden(orden: OrdenServicio) {
  const porMoneda = new Map<string, { total: number; simbolo: string }>();
  for (const item of orden.items) {
    const entry = porMoneda.get(item.moneda.codigo) ?? { total: 0, simbolo: item.moneda.simbolo };
    entry.total += Number(item.precioCosto) * item.cantidad;
    porMoneda.set(item.moneda.codigo, entry);
  }
  return Array.from(porMoneda.entries()).map(([codigo, v]) => ({ codigo, ...v }));
}

// Una orden puede agrupar servicios en fechas distintas; se muestra el rango completo.
function rangoFechas(orden: OrdenServicio) {
  if (orden.items.length === 0) return "-";
  const fechas = orden.items.map((i) => i.fechaServicio).sort();
  const min = formatFecha(fechas[0]);
  const max = formatFecha(fechas[fechas.length - 1]);
  return min === max ? min : `${min} – ${max}`;
}

// Exporta exactamente las órdenes visibles en la tabla (con los filtros ya aplicados) como
// respaldo descargable.
function filasOrdenesCsv(ordenes: OrdenServicio[]) {
  return ordenes.map((o) => ({
    Código: o.codigoOrden,
    Proveedor: o.proveedor?.nombre ?? "",
    Pasajero: extraerPasajero(o.notas) ?? "",
    "Fecha servicio": rangoFechas(o),
    Emisión: formatFechaCorta(o.fechaEmision),
    Estado: o.estado,
    Total: totalOrden(o).map((t) => `${t.simbolo}${formatMonto(t.total)} ${t.codigo}`).join(" + ") || "-",
  }));
}

export default function OrdenesServicioPage() {
  const [ordenes, setOrdenes] = useState<OrdenServicio[]>([]);
  const [total, setTotal] = useState(0);
  const [totales, setTotales] = useState<TotalesOrdenes | null>(null);
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(20);
  const [proveedores, setProveedores] = useState<Opcion[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [cambiandoPago, setCambiandoPago] = useState<string | null>(null);

  const [proveedorId, setProveedorId] = useState("");
  const [fechaDesde, setFechaDesde] = useState("");
  const [fechaHasta, setFechaHasta] = useState("");
  const [codigoOrden, setCodigoOrden] = useState("");
  const [servicio, setServicio] = useState("");
  const [exportando, setExportando] = useState(false);

  const construirParams = (paginaDestino: number, limiteDestino: number) => {
    const params = new URLSearchParams();
    if (proveedorId) params.set("proveedorId", proveedorId);
    if (fechaDesde) params.set("fechaDesde", fechaDesde);
    if (fechaHasta) params.set("fechaHasta", fechaHasta);
    if (codigoOrden) params.set("codigoOrden", codigoOrden);
    if (servicio) params.set("servicio", servicio);
    params.set("page", String(paginaDestino));
    params.set("limit", String(limiteDestino));
    return params;
  };

  const cargar = (paginaDestino: number = page, limiteDestino: number = limit) => {
    setLoading(true);
    setError(null);
    api
      .get<RespuestaOrdenes>(`/ordenes-servicio?${construirParams(paginaDestino, limiteDestino).toString()}`)
      .then((res) => {
        setOrdenes(res.data);
        setTotal(res.total);
        setTotales(res.totales);
        setPage(paginaDestino);
        setLimit(limiteDestino);
      })
      .catch((err) => setError(err instanceof ApiError ? err.message : "No se pudieron cargar las órdenes"))
      .finally(() => setLoading(false));
  };

  // Exporta TODOS los resultados que coinciden con los filtros (no solo la página visible):
  // vuelve a pedir al backend con un límite igual al total ya conocido, en una sola página.
  const exportarCsv = async () => {
    setExportando(true);
    setError(null);
    try {
      const params = construirParams(1, Math.max(total, 1));
      const res = await api.get<RespuestaOrdenes>(`/ordenes-servicio?${params.toString()}`);
      descargarCsv(`ordenes-servicio_${new Date().toISOString().slice(0, 10)}.csv`, filasOrdenesCsv(res.data));
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "No se pudo exportar el CSV");
    } finally {
      setExportando(false);
    }
  };

  useEffect(() => {
    api.get<Opcion[]>("/proveedores").then(setProveedores).catch(() => null);
    cargar(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Un click en la insignia de estado marca/desmarca la orden como pagada al proveedor.
  const togglePago = async (orden: OrdenServicio) => {
    if (orden.estado === "ANULADA") return;
    setCambiandoPago(orden.id);
    try {
      const endpoint = orden.estado === "PAGADA" ? "despagar" : "pagar";
      await api.patch(`/ordenes-servicio/${orden.id}/${endpoint}`);
      cargar(page);
    } catch (err) {
      setError(err instanceof ApiError ? err.message : "No se pudo actualizar el estado de pago");
    } finally {
      setCambiandoPago(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-semibold">Órdenes de servicio</h1>
        <div className="flex gap-2">
          <Link href="/ordenes-servicio/calendario" className="rounded border px-4 py-2 text-sm text-gray-700 hover:bg-gray-50">
            Calendario
          </Link>
          <button
            type="button"
            disabled={total === 0 || exportando}
            onClick={exportarCsv}
            title="Exporta todas las órdenes que coinciden con los filtros, no solo la página visible"
            className="rounded border px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 disabled:opacity-50"
          >
            {exportando ? "Exportando..." : "Descargar CSV"}
          </button>
          <Link href="/ordenes-servicio/nueva" className="rounded bg-gray-900 px-4 py-2 text-sm text-white">
            Nueva orden
          </Link>
        </div>
      </div>
      <p className="text-sm text-gray-500">
        Documento que se envía a un proveedor para pedirle que ejecute uno o más servicios a un precio costo pactado.
      </p>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          cargar(1);
        }}
        className="flex flex-wrap items-end gap-3 rounded-lg border bg-white p-4"
      >
        <div>
          <label className="block text-sm font-medium">Código</label>
          <input
            value={codigoOrden}
            onChange={(e) => setCodigoOrden(e.target.value)}
            placeholder="OS-XXXXXXXX"
            className="mt-1 rounded border px-3 py-2 text-sm font-mono"
          />
        </div>
        <div>
          <label className="block text-sm font-medium">Servicio</label>
          <input
            value={servicio}
            onChange={(e) => setServicio(e.target.value)}
            placeholder="Nombre del servicio"
            className="mt-1 rounded border px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label className="block text-sm font-medium">Proveedor</label>
          <select
            value={proveedorId}
            onChange={(e) => setProveedorId(e.target.value)}
            className="mt-1 rounded border px-3 py-2 text-sm"
          >
            <option value="">Todos</option>
            {proveedores.map((p) => (
              <option key={p.id} value={p.id}>
                {p.nombre}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="block text-sm font-medium">Fecha desde</label>
          <input
            type="date"
            value={fechaDesde}
            onChange={(e) => setFechaDesde(e.target.value)}
            className="mt-1 rounded border px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label className="block text-sm font-medium">Fecha hasta</label>
          <input
            type="date"
            value={fechaHasta}
            onChange={(e) => setFechaHasta(e.target.value)}
            className="mt-1 rounded border px-3 py-2 text-sm"
          />
        </div>
        <button
          type="submit"
          disabled={loading}
          className="rounded bg-gray-900 px-4 py-2 text-sm font-medium text-white disabled:opacity-50"
        >
          {loading ? "Buscando..." : "Buscar"}
        </button>
      </form>

      {error && <p className="text-sm text-red-600">{error}</p>}

      {totales && (
        <div>
          <p className="mb-2 text-xs text-gray-500">
            Totales según los filtros seleccionados (para cuadres de dinero con proveedores).
          </p>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {totales.porEstado.map((t) => (
              <div key={t.estado} className="rounded-lg border bg-white p-4">
                <p className="text-xs font-medium uppercase text-gray-500">{t.estado}</p>
                {t.porMoneda.length === 0 ? (
                  <p className="mt-1 text-sm text-gray-400">-</p>
                ) : (
                  t.porMoneda.map((m) => (
                    <p key={m.codigo} className="mt-1 text-lg font-semibold">
                      {m.simbolo} {formatMonto(m.total)} <span className="text-xs font-normal text-gray-400">{m.codigo}</span>
                    </p>
                  ))
                )}
              </div>
            ))}
            <div className="rounded-lg border bg-gray-900 p-4 text-white">
              <p className="text-xs font-medium uppercase text-gray-300">Total general (sin anuladas)</p>
              {totales.general.length === 0 ? (
                <p className="mt-1 text-sm text-gray-300">-</p>
              ) : (
                totales.general.map((m) => (
                  <p key={m.codigo} className="mt-1 text-lg font-semibold">
                    {m.simbolo} {formatMonto(m.total)} <span className="text-xs font-normal text-gray-300">{m.codigo}</span>
                  </p>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border bg-white">
        <table className="w-full min-w-[640px] text-sm">
          <thead className="bg-gray-50 text-left text-gray-500">
            <tr>
              <th className="px-4 py-2">Código</th>
              <th className="px-4 py-2">Proveedor</th>
              <th className="px-4 py-2">Fecha servicio</th>
              <th className="px-4 py-2">Emisión</th>
              <th className="px-4 py-2">Estado</th>
              <th className="px-4 py-2">Total</th>
            </tr>
          </thead>
          <tbody>
            {loading && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-gray-400">
                  Cargando...
                </td>
              </tr>
            )}
            {!loading && ordenes.length === 0 && (
              <tr>
                <td colSpan={6} className="px-4 py-6 text-center text-gray-400">
                  No hay órdenes de servicio todavía
                </td>
              </tr>
            )}
            {ordenes.map((o) => (
              <tr key={o.id} className="border-t">
                <td className="px-4 py-2 font-mono">
                  <Link href={`/ordenes-servicio/${o.id}`} className="text-blue-600 hover:underline">
                    {o.codigoOrden}
                  </Link>
                </td>
                <td className="px-4 py-2">
                  {o.proveedor?.nombre}
                  {extraerPasajero(o.notas) && (
                    <span className="block text-xs text-gray-400">{extraerPasajero(o.notas)}</span>
                  )}
                </td>
                <td className="px-4 py-2">{rangoFechas(o)}</td>
                <td className="px-4 py-2">{formatFechaCorta(o.fechaEmision)}</td>
                <td className="px-4 py-2">
                  <button
                    type="button"
                    onClick={() => togglePago(o)}
                    disabled={o.estado === "ANULADA" || cambiandoPago === o.id}
                    title={o.estado === "ANULADA" ? undefined : "Click para cambiar el estado de pago"}
                    className={`rounded-full px-2 py-1 text-xs disabled:cursor-not-allowed ${
                      o.estado === "ANULADA"
                        ? "bg-red-100 text-red-700"
                        : o.estado === "PAGADA"
                          ? "bg-emerald-100 text-emerald-700 hover:bg-emerald-200"
                          : "bg-gray-100 hover:bg-gray-200"
                    }`}
                  >
                    {o.estado}
                  </button>
                </td>
                <td className="px-4 py-2">
                  {totalOrden(o).map((t) => (
                    <div key={t.codigo}>
                      {t.simbolo} {formatMonto(t.total)} <span className="text-xs text-gray-400">{t.codigo}</span>
                    </div>
                  ))}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-gray-600">
        <div className="flex items-center gap-2">
          <span>Mostrar</span>
          <select
            value={limit}
            onChange={(e) => cargar(1, Number(e.target.value))}
            disabled={loading}
            className="rounded border px-2 py-1 text-sm"
          >
            <option value={20}>20</option>
            <option value={30}>30</option>
          </select>
          <span>por página</span>
        </div>
        <div className="flex items-center gap-3">
          <span>
            {total === 0 ? "0 resultados" : `${(page - 1) * limit + 1}–${Math.min(page * limit, total)} de ${total}`}
          </span>
          <button
            type="button"
            onClick={() => cargar(page - 1)}
            disabled={page <= 1 || loading}
            className="rounded border px-3 py-1 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Anterior
          </button>
          <span>Página {page} de {Math.max(1, Math.ceil(total / limit))}</span>
          <button
            type="button"
            onClick={() => cargar(page + 1)}
            disabled={page * limit >= total || loading}
            className="rounded border px-3 py-1 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Siguiente
          </button>
        </div>
      </div>
    </div>
  );
}
