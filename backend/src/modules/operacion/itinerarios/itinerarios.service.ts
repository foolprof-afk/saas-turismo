import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';

@Injectable()
export class ItinerariosService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Agenda operativa del rango de fechas (lo que hay que despachar y/o pedirle a los
   * proveedores): todos los ItinerarioServicio programados entre fechaDesde y fechaHasta
   * (inclusive). Filtrable por usuario/vendedor (vendedorIds) y por nombre de servicio
   * (servicioNombre), útil para ver qué reservó cada agente o planificar órdenes de servicio
   * de un servicio en particular.
   */
  async findPorRangoFecha(
    agenciaId: string,
    fechaDesde: string,
    fechaHasta: string,
    vendedorIds?: string[],
    servicioNombre?: string,
  ) {
    const inicioRango = new Date(fechaDesde);
    inicioRango.setHours(0, 0, 0, 0);
    const finRango = new Date(fechaHasta);
    finRango.setHours(23, 59, 59, 999);

    const agenda = await this.prisma.itinerarioServicio.findMany({
      where: {
        dia: {
          fecha: { gte: inicioRango, lte: finRango },
          itinerario: {
            reserva: {
              agenciaId,
              // Despacho/planificación: solo reservas confirmadas y con al menos un pago
              // registrado (lo que realmente se va a operar con los proveedores/operadores).
              // Las canceladas y las pendientes (sin confirmar/sin abono) no deben aparecer acá.
              estado: 'CONFIRMADA',
              pagos: { some: {} },
              ...(vendedorIds && vendedorIds.length ? { vendedorId: { in: vendedorIds } } : {}),
            },
          },
        },
        ...(servicioNombre ? { servicio: { nombre: { contains: servicioNombre, mode: 'insensitive' } } } : {}),
      },
      include: {
        servicio: true,
        vehiculo: { include: { proveedor: true } },
        guia: { include: { proveedor: true } },
        puntoRecogida: true,
        checkin: true,
        dia: {
          include: {
            itinerario: {
              include: { reserva: { include: { cliente: true, vendedor: true, pasajeros: true } } },
            },
          },
        },
      },
      orderBy: [{ dia: { fecha: 'asc' } }, { horaInicio: 'asc' }],
    });

    // OrdenServicioItem no referencia directamente al ItinerarioServicio (ver schema): para
    // saber qué servicios de la agenda ya tienen una orden de servicio emitida a un proveedor
    // (y a cuál), se matchea por servicio + fecha de ejecución (no solo servicio, porque al
    // cubrir un rango de varios días un mismo servicio puede repetirse en días distintos con
    // órdenes distintas).
    const servicioIds = Array.from(new Set(agenda.map((i) => i.servicioId)));
    // Se incluyen también las órdenes ANULADAS: antes se excluían y el servicio quedaba sin
    // ningún dato de orden en la agenda, como si nunca se hubiera emitido una (ver frontend,
    // que la muestra tachada/en rojo en vez de ocultarla).
    const ordenesItems = servicioIds.length
      ? await this.prisma.ordenServicioItem.findMany({
          where: {
            servicioId: { in: servicioIds },
            fechaServicio: { gte: inicioRango, lte: finRango },
            ordenServicio: { agenciaId },
          },
          include: { ordenServicio: { include: { proveedor: true } } },
          orderBy: { ordenServicio: { estado: 'asc' } }, // ANULADA > EMITIDA/PAGADA alfabéticamente, así la vigente gana el Map si hay varias
        })
      : [];
    const ordenPorServicioFecha = new Map(
      ordenesItems.map((oi) => [
        `${oi.servicioId}_${oi.fechaServicio.toISOString().slice(0, 10)}`,
        {
          id: oi.ordenServicio.id,
          codigoOrden: oi.ordenServicio.codigoOrden,
          proveedor: oi.ordenServicio.proveedor,
          estado: oi.ordenServicio.estado,
        },
      ]),
    );

    return agenda.map((item) => {
      const clave = `${item.servicioId}_${item.dia.fecha.toISOString().slice(0, 10)}`;
      const orden = ordenPorServicioFecha.get(clave) ?? null;
      // Responsable a quien contactar para este servicio: si ya tiene orden de servicio emitida,
      // el contacto del proveedor de esa orden; si no, el guía asignado directamente al servicio,
      // o si no, el proveedor dueño del vehículo asignado. En ese orden de prioridad porque es el
      // contacto más específico y vigente disponible en cada caso.
      const responsable = orden
        ? { nombre: orden.proveedor.contacto ?? orden.proveedor.nombre, telefono: orden.proveedor.telefono }
        : item.guia
          ? { nombre: item.guia.nombre, telefono: item.guia.telefono }
          : item.vehiculo?.proveedor
            ? {
                nombre: item.vehiculo.proveedor.contacto ?? item.vehiculo.proveedor.nombre,
                telefono: item.vehiculo.proveedor.telefono,
              }
            : null;
      return {
        ...item,
        fechaEjecucion: item.dia.fecha,
        cantidadPasajeros: item.dia.itinerario.reserva.pasajeros.length,
        proveedorOrdenServicio: orden?.proveedor.nombre ?? null,
        ordenServicio: orden ? { id: orden.id, codigoOrden: orden.codigoOrden, estado: orden.estado } : null,
        responsableNombre: responsable?.nombre ?? null,
        responsableTelefono: responsable?.telefono ?? null,
      };
    });
  }

  findByReserva(agenciaId: string, reservaId: string) {
    return this.prisma.itinerario.findFirst({
      where: { reservaId, reserva: { agenciaId } },
      include: { dias: { include: { servicios: { include: { servicio: true, checkin: true } } }, orderBy: { numeroDia: 'asc' } } },
    });
  }
}
