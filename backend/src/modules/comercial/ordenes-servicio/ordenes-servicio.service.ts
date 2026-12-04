import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { CreateOrdenServicioDto, OrdenServicioItemDto } from './dto/create-orden-servicio.dto';
import { UpdateOrdenServicioDto } from './dto/update-orden-servicio.dto';
import { FiltrosOrdenServicioDto } from './dto/filtros-orden-servicio.dto';

const INCLUDE_ORDEN = {
  proveedor: true,
  usuario: { select: { nombre: true, cliente: { select: { logoUrl: true } } } },
  agencia: { select: { nombre: true, razonSocial: true, rutONit: true, logoUrl: true } },
  items: { include: { servicio: true, moneda: true } },
  historial: { include: { usuario: { select: { nombre: true } } }, orderBy: { fecha: 'desc' } },
} satisfies Prisma.OrdenServicioInclude;

/**
 * Ordenes de servicio: documento independiente de Reserva/Cotizacion que la agencia emite
 * hacia un proveedor pidiéndole ejecutar uno o más de sus servicios a un precio costo pactado.
 * No reserva capacidad ni compromete a ningún cliente; es solo el respaldo/orden de compra que
 * se envía al proveedor (ver documento imprimible en el frontend).
 */
@Injectable()
export class OrdenesServicioService {
  constructor(private readonly prisma: PrismaService) {}

  /**
   * Cada condición se agrega como un elemento independiente de AND (en vez de combinarlas todas
   * dentro de un único items.some) para que fechaDesde/fechaHasta y servicio puedan cumplirse con
   * items DISTINTOS de la misma orden. Ej: una orden con "Transporte" el día 5 y "Tour" el día 10
   * debe matchear fechaDesde=10 + servicio="Transporte" aunque ningún item individual cumpla
   * ambas condiciones a la vez.
   */
  private construirWhere(agenciaId: string, filtros: FiltrosOrdenServicioDto): Prisma.OrdenServicioWhereInput {
    const condiciones: Prisma.OrdenServicioWhereInput[] = [{ agenciaId }];
    if (filtros.proveedorId) condiciones.push({ proveedorId: filtros.proveedorId });
    if (filtros.codigoOrden) condiciones.push({ codigoOrden: { contains: filtros.codigoOrden, mode: 'insensitive' } });
    if (filtros.fechaDesde || filtros.fechaHasta) {
      condiciones.push({
        items: {
          some: {
            fechaServicio: {
              ...(filtros.fechaDesde ? { gte: new Date(filtros.fechaDesde) } : {}),
              // Se agrega T23:59:59.999 para que fechaHasta incluya todo el día, no solo su
              // medianoche (new Date("YYYY-MM-DD") sin hora cae en las 00:00).
              ...(filtros.fechaHasta ? { lte: new Date(`${filtros.fechaHasta}T23:59:59.999`) } : {}),
            },
          },
        },
      });
    }
    if (filtros.servicio) {
      condiciones.push({ items: { some: { servicio: { nombre: { contains: filtros.servicio, mode: 'insensitive' } } } } });
    }
    return { AND: condiciones };
  }

  /**
   * Suma cantidad*precioCosto agrupado por moneda, por estado y en general (para cuadres de
   * dinero con proveedores). El general EXCLUYE las órdenes ANULADAS: no representan dinero
   * realmente comprometido. Se calcula sobre TODAS las órdenes que matchean los filtros, no solo
   * la página actual, para que el total sea correcto sin importar la paginación.
   */
  private calcularTotales(
    ordenes: { estado: string; items: { cantidad: number; precioCosto: Prisma.Decimal; moneda: { codigo: string; simbolo: string } }[] }[],
  ) {
    type PorMoneda = Map<string, { codigo: string; simbolo: string; total: number }>;
    const sumar = (mapa: PorMoneda, items: (typeof ordenes)[number]['items']) => {
      for (const item of items) {
        const entry = mapa.get(item.moneda.codigo) ?? { codigo: item.moneda.codigo, simbolo: item.moneda.simbolo, total: 0 };
        entry.total += Number(item.precioCosto) * item.cantidad;
        mapa.set(item.moneda.codigo, entry);
      }
    };

    const porEstadoMapa = new Map<string, PorMoneda>();
    const generalMapa: PorMoneda = new Map();
    for (const orden of ordenes) {
      const estadoMapa = porEstadoMapa.get(orden.estado) ?? new Map();
      sumar(estadoMapa, orden.items);
      porEstadoMapa.set(orden.estado, estadoMapa);
      if (orden.estado !== 'ANULADA') sumar(generalMapa, orden.items);
    }

    return {
      porEstado: Array.from(porEstadoMapa.entries()).map(([estado, mapa]) => ({
        estado,
        porMoneda: Array.from(mapa.values()),
      })),
      general: Array.from(generalMapa.values()),
    };
  }

  async findAll(agenciaId: string, filtros: FiltrosOrdenServicioDto) {
    const where = this.construirWhere(agenciaId, filtros);
    const [data, total, paraTotales] = await Promise.all([
      this.prisma.ordenServicio.findMany({
        where,
        include: INCLUDE_ORDEN,
        skip: filtros.skip,
        take: filtros.limit,
        orderBy: { fechaEmision: 'desc' },
      }),
      this.prisma.ordenServicio.count({ where }),
      this.prisma.ordenServicio.findMany({
        where,
        select: { estado: true, items: { select: { cantidad: true, precioCosto: true, moneda: { select: { codigo: true, simbolo: true } } } } },
      }),
    ]);
    return { data, total, totales: this.calcularTotales(paraTotales) };
  }

  async findOne(agenciaId: string, id: string) {
    const orden = await this.prisma.ordenServicio.findFirst({ where: { id, agenciaId }, include: INCLUDE_ORDEN });
    if (!orden) throw new NotFoundException('Orden de servicio no encontrada');
    return orden;
  }

  /**
   * Vista de calendario: una entrada por cada combinación orden+día que cae dentro del mes
   * solicitado (no por orden completa), para que una orden con servicios en varios días
   * aparezca en cada día que realmente tiene actividad, agrupando los servicios de ese día.
   * OrdenServicio no referencia a Reserva/Pasajero directamente, así que el pasajero se extrae
   * (si existe) del campo "notas", que la pantalla de creación precarga con "Pasajero: ..."
   * cuando la orden se generó a partir de una reserva.
   */
  async calendario(agenciaId: string, anio: number, mes: number) {
    const inicioMes = new Date(Date.UTC(anio, mes - 1, 1));
    const finMes = new Date(Date.UTC(anio, mes, 1));

    const items = await this.prisma.ordenServicioItem.findMany({
      where: {
        fechaServicio: { gte: inicioMes, lt: finMes },
        ordenServicio: { agenciaId, estado: { not: 'ANULADA' } },
      },
      include: {
        servicio: true,
        ordenServicio: { include: { proveedor: true } },
      },
      orderBy: { fechaServicio: 'asc' },
    });

    const porOrdenDia = new Map<
      string,
      {
        fecha: Date;
        ordenServicioId: string;
        codigoOrden: string;
        estado: string;
        proveedorNombre: string;
        pasajero: string | null;
        servicios: string[];
      }
    >();
    for (const item of items) {
      const clave = `${item.ordenServicioId}_${item.fechaServicio.toISOString().slice(0, 10)}`;
      const entry = porOrdenDia.get(clave) ?? {
        fecha: item.fechaServicio,
        ordenServicioId: item.ordenServicioId,
        codigoOrden: item.ordenServicio.codigoOrden,
        estado: item.ordenServicio.estado,
        proveedorNombre: item.ordenServicio.proveedor.nombre,
        pasajero: this.extraerPasajeroDeNotas(item.ordenServicio.notas),
        servicios: [],
      };
      entry.servicios.push(item.servicio.nombre);
      porOrdenDia.set(clave, entry);
    }
    return Array.from(porOrdenDia.values());
  }

  private extraerPasajeroDeNotas(notas: string | null): string | null {
    if (!notas) return null;
    const match = notas.match(/Pasajero:\s*([^|]+)/);
    return match ? match[1].trim() : null;
  }

  private generarCodigoOrden(): string {
    return `OS-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  /**
   * Valida que cada item pertenezca a un servicio de la agencia, y congela precioCosto/monedaId
   * tomándolos del servicio salvo que se haya indicado un precioCosto y/o monedaId manual para
   * esa orden puntual (p. ej. el mismo servicio se pactó en otra moneda con este proveedor). No
   * se exige que el servicio esté asignado al proveedor de la orden: un mismo servicio puede ser
   * ejecutado por más de un proveedor, así que el proveedor de la orden es independiente del
   * proveedorId "por defecto" que tenga cada Servicio (ver Servicio.proveedorId, que solo sirve
   * como referencia/precio costo por defecto).
   */
  private async construirItems(agenciaId: string, items: OrdenServicioItemDto[]) {
    const servicioIds = items.map((i) => i.servicioId);
    const monedaIds = Array.from(new Set(items.filter((i) => i.monedaId).map((i) => i.monedaId as string)));
    // in: [] simplemente no matchea nada, así que llamar siempre a findMany evita tener que
    // ramificar con una promesa resuelta a mano (y el problema de tipos que eso traía).
    const [servicios, monedas] = await Promise.all([
      this.prisma.servicio.findMany({ where: { id: { in: servicioIds }, agenciaId } }),
      this.prisma.moneda.findMany({ where: { id: { in: monedaIds }, agenciaId } }),
    ]);

    return items.map((item) => {
      const servicio = servicios.find((s) => s.id === item.servicioId);
      if (!servicio) throw new NotFoundException(`Servicio ${item.servicioId} no encontrado`);
      const precioCosto = item.precioCosto ?? (servicio.precioCosto !== null ? Number(servicio.precioCosto) : null);
      if (precioCosto === null) {
        throw new BadRequestException(
          `El servicio "${servicio.nombre}" no tiene precio costo definido; indícalo manualmente en la orden`,
        );
      }
      let monedaId = servicio.monedaId;
      if (item.monedaId) {
        const moneda = monedas.find((m) => m.id === item.monedaId);
        if (!moneda) throw new NotFoundException(`Moneda ${item.monedaId} no encontrada`);
        monedaId = moneda.id;
      }
      return {
        servicioId: servicio.id,
        cantidad: item.cantidad,
        precioCosto,
        monedaId,
        fechaServicio: new Date(item.fechaServicio),
      };
    });
  }

  async create(agenciaId: string, usuarioId: string, dto: CreateOrdenServicioDto) {
    const proveedor = await this.prisma.proveedor.findFirst({ where: { id: dto.proveedorId, agenciaId } });
    if (!proveedor) throw new NotFoundException('Proveedor no encontrado');

    const items = await this.construirItems(agenciaId, dto.items);

    return this.prisma.ordenServicio.create({
      data: {
        agenciaId,
        proveedorId: proveedor.id,
        usuarioId,
        codigoOrden: this.generarCodigoOrden(),
        notas: dto.notas,
        items: { create: items },
      },
      include: INCLUDE_ORDEN,
    });
  }

  /**
   * Modifica las líneas/notas de una orden ya emitida, registrando en OrdenServicioHistorial
   * cada línea agregada, quitada o con cantidad/fecha/precio modificados (con el usuario que
   * hizo el cambio), para uso interno. El documento impreso/descargado solo lee items/notas
   * actuales, nunca el historial (ver frontend).
   */
  async actualizar(agenciaId: string, id: string, usuarioId: string, dto: UpdateOrdenServicioDto) {
    const orden = await this.prisma.ordenServicio.findFirst({
      where: { id, agenciaId },
      include: { items: { include: { servicio: true } } },
    });
    if (!orden) throw new NotFoundException('Orden de servicio no encontrada');
    if (orden.estado === 'ANULADA') throw new BadRequestException('No se puede modificar una orden anulada');

    const nuevosItems = await this.construirItems(agenciaId, dto.items);

    const servicioIds = Array.from(new Set(dto.items.map((i) => i.servicioId)));
    const servicios = await this.prisma.servicio.findMany({ where: { id: { in: servicioIds }, agenciaId } });
    const nombrePorId = new Map(servicios.map((s) => [s.id, s.nombre]));

    const idsEnviados = new Set(dto.items.filter((i) => i.id).map((i) => i.id as string));
    const historial: { usuarioId: string; descripcion: string }[] = [];

    for (const item of orden.items) {
      if (!idsEnviados.has(item.id)) {
        historial.push({ usuarioId, descripcion: `Se quitó "${item.servicio.nombre}" (cantidad ${item.cantidad})` });
      }
    }

    dto.items.forEach((linea) => {
      const nombre = nombrePorId.get(linea.servicioId) ?? linea.servicioId;
      const actual = linea.id ? orden.items.find((i) => i.id === linea.id) : undefined;
      if (!actual) {
        historial.push({ usuarioId, descripcion: `Se agregó "${nombre}" (cantidad ${linea.cantidad})` });
        return;
      }
      if (actual.cantidad !== linea.cantidad) {
        historial.push({
          usuarioId,
          descripcion: `Se cambió la cantidad de "${nombre}" de ${actual.cantidad} a ${linea.cantidad}`,
        });
      }
      const fechaActual = actual.fechaServicio.toISOString().slice(0, 10);
      if (linea.fechaServicio.slice(0, 10) !== fechaActual) {
        historial.push({
          usuarioId,
          descripcion: `Se cambió la fecha de "${nombre}" de ${fechaActual} a ${linea.fechaServicio.slice(0, 10)}`,
        });
      }
      const precioNuevo = linea.precioCosto ?? Number(actual.precioCosto);
      if (Number(actual.precioCosto) !== precioNuevo) {
        historial.push({
          usuarioId,
          descripcion: `Se cambió el precio costo de "${nombre}" de ${actual.precioCosto} a ${precioNuevo}`,
        });
      }
    });

    await this.prisma.$transaction([
      this.prisma.ordenServicio.update({
        where: { id },
        data: { notas: dto.notas, items: { deleteMany: {}, create: nuevosItems } },
      }),
      ...(historial.length
        ? [this.prisma.ordenServicioHistorial.createMany({ data: historial.map((h) => ({ ...h, ordenServicioId: id })) })]
        : []),
    ]);

    return this.findOne(agenciaId, id);
  }

  async anular(agenciaId: string, id: string) {
    await this.findOne(agenciaId, id);
    return this.prisma.ordenServicio.update({ where: { id }, data: { estado: 'ANULADA' } });
  }

  /**
   * Marca/desmarca el pago de la orden al proveedor (un click en el listado o en el detalle).
   * Solo aplica entre EMITIDA y PAGADA; una orden ANULADA no se puede marcar como pagada.
   */
  async marcarPagada(agenciaId: string, id: string, pagada: boolean) {
    const orden = await this.findOne(agenciaId, id);
    if (orden.estado === 'ANULADA') {
      throw new BadRequestException('No se puede cambiar el estado de pago de una orden anulada');
    }
    return this.prisma.ordenServicio.update({
      where: { id },
      data: { estado: pagada ? 'PAGADA' : 'EMITIDA' },
    });
  }

  async eliminar(agenciaId: string, id: string) {
    await this.findOne(agenciaId, id);
    return this.prisma.ordenServicio.delete({ where: { id } });
  }
}
