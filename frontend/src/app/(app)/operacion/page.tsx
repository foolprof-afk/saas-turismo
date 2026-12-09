"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { api, ApiError } from "@/lib/api";
import { hoyLocal, formatFecha } from "@/lib/fecha";

interface UsuarioOpcion {
  id: string;
  nombre: string;
}

interface ItemAgenda {
  id: string;
  horaInicio: string;
  estado: string;
  fechaEjecucion: string;
  cantidadPasajeros: number;
  servicio: { nombre: string };
  proveedorOrdenServicio: string | null;
  ordenServicio: { id: string; codigoOrden: string; estado: string } | null;
  responsableNombre: string | null;
  responsableTelefono: string | null;
  dia: {
    itinerario: {
      reserva: {
        estado: string;
        codigoReserva: string;
        cliente: { nombre: string };
        vendedor: { nombre: string };
        pasajeros: { nombre: string }[];
      };
    };
  };
}

const COLOR_ESTADO_RESERVA: Record<string, string> = {
  CONFIRMADA: "bg-green-100 text-green-700",
  PENDIENTE: "bg-yellow-100 text-yellow-700",
  OPERADA: "bg-blue-100 text-blue-700",
  CANCELADA: "bg-red-100 text-red-700",
};

export default function OperacionPage() {
  const [vista, setVista] = useState<"despacho" | "servicios">("despacho");
  const [fechaDesde, setFechaDesde] = useState(hoyLocal);
  const [fechaHasta, setFechaHasta] = useState(hoyLocal);
  const [servicioFiltro, setServicioFiltro] = useState("");
  const [agenda, setAgenda] = useState<ItemAgenda[]>([]);
  const [usuarios, setUsuarios] = useState<UsuarioOpcion[]>([]);
  const [usuariosSeleccionados, setUsuariosSeleccionados] = useState<Set<string>>(new Set());
  const [codigoManual, setCodigoManual] = useState("");
  const [mensaje, setMensaje] = useState<string | null>(null);

  useEffect(() => {
    api
      .get<UsuarioOpcion[]>("/usuarios")
      .then((lista) => {
        setUsuarios(lista);
        setUsuariosSeleccionados(new Set(lista.map((u) => u.id)));
      })
      .catch(() => null);
  }, []);

  const cargarAgenda = () => {
    const todosSeleccionados = usuarios.length > 0 && usuariosSeleccionados.size === usuarios.length;
    const params = new URLSearchParams({ fechaDesde, fechaHasta });
    if (!todosSeleccionados && usuariosSeleccionados.size > 0) {
      params.set("usuarioIds", Array.from(usuariosSeleccionados).join(","));
    }
    if (servicioFiltro.trim()) params.set("servicio", servicioFiltro.trim());
    api
      .get<ItemAgenda[]>(`/itinerarios?${params.toString()}`)
      .then(setAgenda)
      .catch(() => setAgenda([]));
  };

  useEffect(cargarAgenda, [fechaDesde, fechaHasta, servicioFiltro, usuariosSeleccionados, usuarios]);

  const toggleUsuario = (id: string) => {
    setUsuariosSeleccionados((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const seleccionarTodos = () => setUsuariosSeleccionados(new Set(usuarios.map((u) => u.id)));
  const deseleccionarTodos = () => setUsuariosSeleccionados(new Set());

  const hacerCheckinManual = async (e: React.FormEvent) => {
    e.preventDefault();
    setMensaje(null);
    try {
      await api.post("/checkin/manual", { codigoReserva: codigoManual });
      setMensaje("Check-in realizado correctamente");
      setCodigoManual("");
      cargarAgenda();
    } catch (err) {
      setMensaje(err instanceof ApiError ? err.message : "Error al hacer check-in");
    }
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-semibold">Operación — Despacho y servicios</h1>
        <div className="flex gap-2">
          <button
            onClick={() => setVista("despacho")}
            className={`rounded px-3 py-1.5 text-sm font-medium ${vista === "despacho" ? "bg-gray-900 text-white" : "border text-gray-700"}`}
          >
            Despacho
          </button>
          <button
            onClick={() => setVista("servicios")}
            title="Lista de servicios por fecha con contacto del responsable, útil para emitir órdenes de servicio"
            className={`rounded px-3 py-1.5 text-sm font-medium ${vista === "servicios" ? "bg-gray-900 text-white" : "border text-gray-700"}`}
          >
            Servicios
          </button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3 rounded-lg border bg-white p-4">
        <div>
          <label className="block text-xs font-medium text-gray-500">Fecha desde</label>
          <input
            type="date"
            value={fechaDesde}
            onChange={(e) => setFechaDesde(e.target.value)}
            className="mt-1 rounded border px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-500">Fecha hasta</label>
          <input
            type="date"
            value={fechaHasta}
            onChange={(e) => setFechaHasta(e.target.value)}
            className="mt-1 rounded border px-3 py-2 text-sm"
          />
        </div>
        <div>
          <label className="block text-xs font-medium text-gray-500">Servicio</label>
          <input
            type="text"
            value={servicioFiltro}
            onChange={(e) => setServicioFiltro(e.target.value)}
            placeholder="Nombre del servicio"
            className="mt-1 rounded border px-3 py-2 text-sm"
          />
        </div>
      </div>

      <div className="rounded-lg border bg-white p-4">
        <div className="mb-2 flex items-center justify-between">
          <label className="block text-sm font-medium">Filtrar por usuario</label>
          <div className="flex gap-3 text-xs text-blue-600">
            <button type="button" onClick={seleccionarTodos} className="hover:underline">
              Seleccionar todos
            </button>
            <button type="button" onClick={deseleccionarTodos} className="hover:underline">
              Quitar todos
            </button>
          </div>
        </div>
        <div className="flex flex-wrap gap-3">
          {usuarios.map((u) => (
            <label key={u.id} className="flex items-center gap-1 text-sm">
              <input
                type="checkbox"
                checked={usuariosSeleccionados.has(u.id)}
                onChange={() => toggleUsuario(u.id)}
              />
              {u.nombre}
            </label>
          ))}
        </div>
      </div>

      <form onSubmit={hacerCheckinManual} className="flex items-end gap-2 rounded-lg border bg-white p-4">
        <div className="flex-1">
          <label className="block text-sm font-medium">Check-in manual por código de reserva</label>
          <input
            required
            value={codigoManual}
            onChange={(e) => setCodigoManual(e.target.value)}
            placeholder="RES-XXXXXXXX"
            className="mt-1 w-full rounded border px-3 py-2 text-sm font-mono"
          />
        </div>
        <button type="submit" className="rounded bg-gray-900 px-4 py-2 text-sm text-white">
          Check-in
        </button>
      </form>
      {mensaje && <p className="text-sm">{mensaje}</p>}

      {vista === "despacho" && (
        <div className="overflow-x-auto rounded-lg border bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-gray-50 text-left text-gray-500">
              <tr>
                <th className="px-4 py-2">Fecha</th>
                <th className="px-4 py-2">Hora</th>
                <th className="px-4 py-2">Servicio</th>
                <th className="px-4 py-2">Proveedor</th>
                <th className="px-4 py-2">Orden de servicio</th>
                <th className="px-4 py-2">Reserva</th>
                <th className="px-4 py-2">Cliente</th>
                <th className="px-4 py-2">Vendedor</th>
                <th className="px-4 py-2">Pasajeros</th>
                <th className="px-4 py-2">Estado</th>
              </tr>
            </thead>
            <tbody>
              {agenda.length === 0 && (
                <tr>
                  <td colSpan={10} className="px-4 py-6 text-center text-gray-400">
                    Sin servicios programados para este rango de fechas
                  </td>
                </tr>
              )}
              {agenda.map((item) => {
                const ordenAnulada = item.ordenServicio?.estado === "ANULADA";
                const enlazado = Boolean(item.proveedorOrdenServicio) && !ordenAnulada;
                const estadoReserva = item.dia.itinerario.reserva.estado;
                return (
                  <tr key={item.id} className={`border-t ${enlazado ? "bg-green-50" : ordenAnulada ? "bg-red-50" : ""}`}>
                    <td className="px-4 py-2 whitespace-nowrap">{formatFecha(item.fechaEjecucion)}</td>
                    <td className="px-4 py-2">{item.horaInicio}</td>
                    <td className={`px-4 py-2 ${enlazado ? "font-medium text-green-700" : ""}`}>
                      {item.servicio.nombre}
                    </td>
                    <td
                      className={`px-4 py-2 ${
                        enlazado ? "font-medium text-green-700" : ordenAnulada ? "text-red-600 line-through" : "text-gray-400"
                      }`}
                    >
                      {item.proveedorOrdenServicio ?? "-"}
                    </td>
                    <td className="px-4 py-2 font-mono">
                      {item.ordenServicio ? (
                        <Link
                          href={`/ordenes-servicio/${item.ordenServicio.id}`}
                          className={ordenAnulada ? "text-red-600 line-through hover:underline" : "text-blue-600 hover:underline"}
                        >
                          {item.ordenServicio.codigoOrden}
                        </Link>
                      ) : (
                        <span className="text-gray-400">-</span>
                      )}
                      {ordenAnulada && <span className="ml-1 text-xs text-red-500">(anulada)</span>}
                    </td>
                    <td className="px-4 py-2 font-mono">{item.dia.itinerario.reserva.codigoReserva}</td>
                    <td className="px-4 py-2">{item.dia.itinerario.reserva.cliente.nombre}</td>
                    <td className="px-4 py-2">{item.dia.itinerario.reserva.vendedor?.nombre ?? "-"}</td>
                    <td className="px-4 py-2">
                      {item.dia.itinerario.reserva.pasajeros.map((p) => p.nombre).join(", ")}
                    </td>
                    <td className="px-4 py-2">
                      <span
                        className={`rounded-full px-2 py-1 text-xs ${
                          COLOR_ESTADO_RESERVA[estadoReserva] ?? "bg-gray-100 text-gray-700"
                        }`}
                      >
                        {estadoReserva}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {vista === "servicios" && (
        <div className="overflow-x-auto rounded-lg border bg-white">
          <table className="w-full min-w-[720px] text-sm">
            <thead className="bg-gray-50 text-left text-gray-500">
              <tr>
                <th className="px-4 py-2">Servicio</th>
                <th className="px-4 py-2">Cantidad</th>
                <th className="px-4 py-2">Reserva</th>
                <th className="px-4 py-2">Fecha de ejecución</th>
                <th className="px-4 py-2">Orden de servicio</th>
                <th className="px-4 py-2">Responsable</th>
                <th className="px-4 py-2">Teléfono</th>
              </tr>
            </thead>
            <tbody>
              {agenda.length === 0 && (
                <tr>
                  <td colSpan={7} className="px-4 py-6 text-center text-gray-400">
                    Sin servicios programados para este rango de fechas
                  </td>
                </tr>
              )}
              {agenda.map((item) => {
                const ordenAnulada = item.ordenServicio?.estado === "ANULADA";
                const enlazado = Boolean(item.ordenServicio) && !ordenAnulada;
                return (
                  <tr key={item.id} className={`border-t ${enlazado ? "bg-green-50" : ordenAnulada ? "bg-red-50" : ""}`}>
                    <td className={`px-4 py-2 ${enlazado ? "font-medium text-green-700" : ""}`}>{item.servicio.nombre}</td>
                    <td className="px-4 py-2">{item.cantidadPasajeros}</td>
                    <td className="px-4 py-2 font-mono">{item.dia.itinerario.reserva.codigoReserva}</td>
                    <td className="px-4 py-2 whitespace-nowrap">{formatFecha(item.fechaEjecucion)}</td>
                    <td className="px-4 py-2 font-mono">
                      {item.ordenServicio ? (
                        <Link
                          href={`/ordenes-servicio/${item.ordenServicio.id}`}
                          className={ordenAnulada ? "text-red-600 line-through hover:underline" : "text-blue-600 hover:underline"}
                        >
                          {item.ordenServicio.codigoOrden}
                        </Link>
                      ) : (
                        <span className="text-gray-400">Sin orden</span>
                      )}
                      {ordenAnulada && <span className="ml-1 text-xs text-red-500">(anulada)</span>}
                    </td>
                    <td className="px-4 py-2">{item.responsableNombre ?? "-"}</td>
                    <td className="px-4 py-2">{item.responsableTelefono ?? "-"}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
