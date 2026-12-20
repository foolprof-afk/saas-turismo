import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { ReservasService } from '../reservas/reservas.service';
import { TipoPasajeroDto } from '../reservas/dto/create-reserva.dto';
import { CreateCotizacionDto } from './dto/create-cotizacion.dto';
import { SimularCotizacionDto } from './dto/simular-cotizacion.dto';
import { UpdateCotizacionDto } from './dto/update-cotizacion.dto';
import { resolverVendedorIdsPermitidos } from '../../../common/utils/visibilidad.util';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { convertirMonto } from '../../../common/utils/reserva-montos.util';
import { firmarEnlaceCotizacion, verificarEnlaceCotizacion } from '../../../common/utils/enlace-cotizacion-token.util';
import { firmarEnlaceReserva } from '../../../common/utils/enlace-reserva-token.util';
import { LinksCortosService } from '../../links-cortos/links-cortos.service';
import { LinksPagoService } from '../../finanzas/links-pago/links-pago.service';

export interface FiltrosCotizacion {
  estado?: string;
  // Búsqueda libre: hace match (contains, insensitive) contra el código de cotización, el
  // nombre del pasajero responsable o su teléfono, para que el mismo cuadro de búsqueda del
  // listado sirva tanto para "COT-XXXXXXXX" como para el nombre o el número del cliente.
  q?: string;
  vendedorId?: string;
  clienteId?: string;
  fechaInicio?: string;
  fechaFin?: string;
  sortBy?: 'fecha' | 'nombre';
  sortDir?: 'asc' | 'desc';
}

const INCLUDE_COTIZACION = {
  cliente: true,
  vendedor: true,
  listaPrecio: true,
  moneda: true,
  reserva: { select: { id: true, codigoReserva: true } },
  items: {
    include: { servicio: true, moneda: true },
    orderBy: [{ fecha: 'asc' }, { orden: 'asc' }] as Prisma.CotizacionItemOrderByWithRelationInput[],
  },
  historial: { include: { usuario: { select: { nombre: true } } }, orderBy: { fecha: 'desc' as const } },
};

@Injectable()
export class CotizacionesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reservasService: ReservasService,
    private readonly linksCortosService: LinksCortosService,
    private readonly linksPagoService: LinksPagoService,
  ) {}

  private construirWhere(
    agenciaId: string,
    filtros: FiltrosCotizacion = {},
    vendedorIdsPermitidos: string[] | null = null,
  ): Prisma.CotizacionWhereInput {
    // Búsqueda por código/nombre/teléfono (q) tiene prioridad absoluta: se ignoran estado,
    // vendedor, cliente y rango de fechas, así no hay que "limpiar" los demás filtros primero
    // para poder encontrar una cotización por estos datos. La restricción de visibilidad por
    // vendedor (vendedorIdsPermitidos) sí se mantiene siempre, es de seguridad, no un filtro.
    if (filtros.q) {
      const q = filtros.q.trim();
      return {
        agenciaId,
        ...(vendedorIdsPermitidos ? { vendedorId: { in: vendedorIdsPermitidos } } : {}),
        OR: [
          { codigoCotizacion: { contains: q, mode: 'insensitive' } },
          { pasajeroResponsable: { contains: q, mode: 'insensitive' } },
          { telefonoResponsable: { contains: q, mode: 'insensitive' } },
        ],
      };
    }

    const where: Prisma.CotizacionWhereInput = { agenciaId };

    if (filtros.estado) where.estado = filtros.estado as Prisma.EnumEstadoCotizacionFilter['equals'];
    if (filtros.vendedorId) {
      if (vendedorIdsPermitidos && !vendedorIdsPermitidos.includes(filtros.vendedorId)) {
        throw new ForbiddenException('No tienes permiso para ver las cotizaciones de ese vendedor');
      }
      where.vendedorId = filtros.vendedorId;
    } else if (vendedorIdsPermitidos) {
      where.vendedorId = { in: vendedorIdsPermitidos };
    }
    if (filtros.clienteId) where.clienteId = filtros.clienteId;
    if (filtros.fechaInicio || filtros.fechaFin) {
      where.fechaServicio = {
        ...(filtros.fechaInicio ? { gte: new Date(filtros.fechaInicio) } : {}),
        // Se agrega T23:59:59.999 para que fechaFin incluya todo el día, no solo su medianoche
        // (new Date("YYYY-MM-DD") sin hora cae en las 00:00, excluyendo el resto del día).
        ...(filtros.fechaFin ? { lte: new Date(`${filtros.fechaFin}T23:59:59.999`) } : {}),
      };
    }
    return where;
  }

  async findAll(agenciaId: string, skip = 0, take = 20, filtros: FiltrosCotizacion = {}, user?: AuthenticatedUser) {
    const vendedorIdsPermitidos = user ? await resolverVendedorIdsPermitidos(this.prisma, user) : null;
    const where = this.construirWhere(agenciaId, filtros, vendedorIdsPermitidos);
    const sortDir = filtros.sortDir ?? 'desc';
    const orderBy: Prisma.CotizacionOrderByWithRelationInput =
      filtros.sortBy === 'fecha'
        ? { fechaServicio: sortDir }
        : filtros.sortBy === 'nombre'
          ? { pasajeroResponsable: sortDir }
          : { createdAt: 'desc' };
    const [items, total] = await Promise.all([
      this.prisma.cotizacion.findMany({ where, include: INCLUDE_COTIZACION, skip, take, orderBy }),
      this.prisma.cotizacion.count({ where }),
    ]);
    return { items, total };
  }

  async findOne(agenciaId: string, id: string, user?: AuthenticatedUser) {
    const vendedorIdsPermitidos = user ? await resolverVendedorIdsPermitidos(this.prisma, user) : null;
    const cotizacion = await this.prisma.cotizacion.findFirst({
      where: {
        id,
        agenciaId,
        ...(vendedorIdsPermitidos ? { vendedorId: { in: vendedorIdsPermitidos } } : {}),
      },
      include: { ...INCLUDE_COTIZACION, agencia: { select: { logoUrl: true, nombre: true } } },
    });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    return cotizacion;
  }

  private generarCodigoCotizacion(): string {
    return `COT-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  /**
   * Cliente = identidad comercial bajo la cual vende el usuario logueado, igual que en
   * ReservasService.resolverClientePropio (ver arquitectura-backend.md).
   */
  private async resolverClientePropio(agenciaId: string, vendedorId: string) {
    const existente = await this.prisma.cliente.findUnique({ where: { usuarioId: vendedorId } });
    if (existente) return existente;

    const usuario = await this.prisma.usuario.findUniqueOrThrow({ where: { id: vendedorId } });
    return this.prisma.cliente.create({
      data: { agenciaId, usuarioId: vendedorId, nombre: usuario.nombre },
    });
  }

  /**
   * Valida que la lista de precios exista y que el usuario tenga acceso a ella: el admin
   * puede usar cualquiera activa de la agencia, el resto solo las asignadas explícitamente
   * en Usuario.listasPrecio (ver ListasPrecioService.misListas).
   */
  private async resolverListaPrecio(agenciaId: string, user: AuthenticatedUser, listaPrecioId?: string) {
    if (!listaPrecioId) return null;
    const lista = await this.prisma.listaPrecio.findFirst({
      where: { id: listaPrecioId, agenciaId, estado: 'ACTIVO' },
    });
    if (!lista) throw new NotFoundException('Lista de precio no encontrada');
    if (user.rol !== 'admin') {
      const usuario = await this.prisma.usuario.findUnique({
        where: { id: user.userId },
        select: { listasPrecio: { select: { id: true } } },
      });
      const permitido = usuario?.listasPrecio.some((l) => l.id === listaPrecioId);
      if (!permitido) throw new ForbiddenException('No tienes acceso a esa lista de precios');
    }
    return lista;
  }

  /**
   * Valida que la moneda exista y pertenezca a la agencia. Es la moneda en la que se le
   * presenta el total al cliente; cada línea conserva su propia moneda de origen (visible
   * individualmente en cada item) y se convierte al vuelo con convertirMonto (ver
   * totalConvertido en findOne). Si no se especifica monedaId, se usa por defecto la moneda
   * principal de la agencia (Moneda.esPrincipal) en lugar de dejar la cotización sin moneda.
   */
  private async resolverMoneda(agenciaId: string, monedaId?: string) {
    if (!monedaId) {
      return this.prisma.moneda.findFirst({ where: { agenciaId, esPrincipal: true } });
    }
    const moneda = await this.prisma.moneda.findFirst({ where: { id: monedaId, agenciaId } });
    if (!moneda) throw new NotFoundException('Moneda no encontrada');
    return moneda;
  }

  private async construirItems(
    agenciaId: string,
    items: { servicioId: string; fecha?: string; precioUnitario?: number; cantidad?: number }[],
    factor: number,
    cantidadPersonas: number,
    // Fecha por defecto para los items que no especifican la suya propia (p. ej. al crear una
    // cotización desde cero, antes de ajustar fecha por servicio).
    fechaServicioDefault: Date,
  ) {
    const itemsData: {
      servicioId: string;
      fecha: Date;
      orden: number;
      cantidad: number;
      precioUnitario: number;
      monedaId: string;
    }[] = [];
    for (const [orden, item] of items.entries()) {
      const servicio = await this.prisma.servicio.findFirst({ where: { id: item.servicioId, agenciaId } });
      if (!servicio) throw new NotFoundException(`Servicio no encontrado: ${item.servicioId}`);
      itemsData.push({
        servicioId: servicio.id,
        fecha: item.fecha ? new Date(item.fecha) : fechaServicioDefault,
        orden,
        cantidad: item.cantidad ?? cantidadPersonas,
        precioUnitario: item.precioUnitario ?? Number(servicio.precioBase) * factor,
        monedaId: servicio.monedaId,
      });
    }
    return itemsData;
  }

  /**
   * Simulación de precio de solo lectura (gap "simulación de precio" /
   * `get_service_price` en docs/ai-integration/AI_INTEGRATION_PLAN.md §3): calcula el total de
   * una posible cotización reutilizando resolverListaPrecio/resolverMoneda/construirItems, sin
   * crear ningún registro en la base de datos. Pensado para que un agente (GPT/OpenClaw)
   * consulte un precio real antes de que el vendedor decida crear la cotización de verdad.
   */
  async simularPrecio(agenciaId: string, user: AuthenticatedUser, dto: SimularCotizacionDto) {
    const listaPrecio = await this.resolverListaPrecio(agenciaId, user, dto.listaPrecioId);
    const monedaPresentacion = await this.resolverMoneda(agenciaId, dto.monedaId);
    const factor = 1 + (listaPrecio ? Number(listaPrecio.porcentajeAdicional) : 0) / 100;
    const itemsData = await this.construirItems(
      agenciaId,
      dto.items,
      factor,
      dto.cantidadPersonas,
      new Date(dto.fechaServicio),
    );

    const servicios = await this.prisma.servicio.findMany({
      where: { id: { in: itemsData.map((item) => item.servicioId) }, agenciaId },
      include: { moneda: true },
    });
    const serviciosPorId = new Map(servicios.map((servicio) => [servicio.id, servicio]));

    const items = itemsData.map((item) => {
      const servicio = serviciosPorId.get(item.servicioId);
      const subtotal = item.precioUnitario * item.cantidad;
      const subtotalConvertido =
        monedaPresentacion && servicio
          ? convertirMonto(subtotal, Number(servicio.moneda.tasaCambio), Number(monedaPresentacion.tasaCambio))
          : null;
      return {
        servicioId: item.servicioId,
        servicioNombre: servicio?.nombre ?? null,
        fecha: item.fecha,
        cantidad: item.cantidad,
        precioUnitario: item.precioUnitario,
        moneda: servicio ? { codigo: servicio.moneda.codigo, simbolo: servicio.moneda.simbolo } : null,
        subtotal,
        subtotalConvertido,
      };
    });

    const total = items.reduce((acc, item) => acc + (item.subtotalConvertido ?? item.subtotal), 0);

    return {
      items,
      moneda: monedaPresentacion
        ? { id: monedaPresentacion.id, codigo: monedaPresentacion.codigo, simbolo: monedaPresentacion.simbolo }
        : null,
      total,
      nota:
        'Simulación de solo lectura: no crea ninguna cotización ni reserva. El precio final puede ' +
        'cambiar si cambia precioBase o la lista de precios antes de crear la cotización real.',
    };
  }

  async create(agenciaId: string, vendedorId: string, user: AuthenticatedUser, dto: CreateCotizacionDto) {
    const listaPrecio = await this.resolverListaPrecio(agenciaId, user, dto.listaPrecioId);
    const moneda = await this.resolverMoneda(agenciaId, dto.monedaId);
    const factor = 1 + (listaPrecio ? Number(listaPrecio.porcentajeAdicional) : 0) / 100;
    const itemsData = await this.construirItems(
      agenciaId,
      dto.items,
      factor,
      dto.cantidadPersonas,
      new Date(dto.fechaServicio),
    );
    const cliente = await this.resolverClientePropio(agenciaId, vendedorId);

    // 'catalogo_web' = usuario interno restringido (usuario.web) usado por el catálogo público
    // del Front Office; cualquier otro rol que llegue a crear una cotización lo hace desde el
    // Back Office tradicional (ver CotizacionesController.create y PRD Guatetur Front Office).
    const origen = user.rol === 'catalogo_web' ? 'AUTOSERVICIO_WEB' : 'BACK_OFFICE';
    if (origen === 'AUTOSERVICIO_WEB' && (!dto.emailResponsable || !dto.telefonoResponsable)) {
      throw new BadRequestException(
        'El autoservicio web requiere correo electrónico y teléfono del responsable antes de solicitar la cotización',
      );
    }

    const cotizacion = await this.prisma.cotizacion.create({
      data: {
        agenciaId,
        clienteId: cliente.id,
        vendedorId,
        listaPrecioId: listaPrecio?.id,
        monedaId: moneda?.id,
        codigoCotizacion: this.generarCodigoCotizacion(),
        cantidadPersonas: dto.cantidadPersonas,
        pasajeroResponsable: dto.pasajeroResponsable,
        documentoResponsable: dto.documentoResponsable,
        telefonoResponsable: dto.telefonoResponsable,
        emailResponsable: dto.emailResponsable,
        fechaServicio: new Date(dto.fechaServicio),
        notas: dto.notas,
        origen,
        items: { create: itemsData },
      },
    });

    await this.prisma.cotizacionHistorial.create({
      data: { cotizacionId: cotizacion.id, usuarioId: vendedorId, descripcion: 'Se creó la cotización' },
    });

    return this.findOne(agenciaId, cotizacion.id, user);
  }

  /**
   * Actualiza los datos de la cotización. Solo permitido mientras está PENDIENTE (ver docstring
   * de UpdateCotizacionDto). Si cambia la lista de precios y no se reenvían items, se recalcula
   * el precioUnitario de los items existentes con el nuevo factor.
   */
  async actualizar(agenciaId: string, id: string, user: AuthenticatedUser, dto: UpdateCotizacionDto) {
    const cotizacion = await this.prisma.cotizacion.findFirst({ where: { id, agenciaId } });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    if (cotizacion.estado !== 'PENDIENTE') {
      throw new BadRequestException('Solo se pueden modificar cotizaciones pendientes');
    }

    const data: Prisma.CotizacionUncheckedUpdateInput = {};
    const cambios: string[] = [];
    if (dto.cantidadPersonas !== undefined && dto.cantidadPersonas !== cotizacion.cantidadPersonas) {
      data.cantidadPersonas = dto.cantidadPersonas;
      cambios.push(`Se cambió la cantidad de personas a ${dto.cantidadPersonas}`);
    }
    if (dto.pasajeroResponsable !== undefined && dto.pasajeroResponsable !== cotizacion.pasajeroResponsable) {
      data.pasajeroResponsable = dto.pasajeroResponsable;
      cambios.push(`Se cambió el pasajero responsable a "${dto.pasajeroResponsable}"`);
    }
    if (dto.documentoResponsable !== undefined) data.documentoResponsable = dto.documentoResponsable;
    if (dto.telefonoResponsable !== undefined) data.telefonoResponsable = dto.telefonoResponsable;
    if (dto.fechaServicio !== undefined) {
      data.fechaServicio = new Date(dto.fechaServicio);
      cambios.push(`Se cambió la fecha de servicio a ${dto.fechaServicio.slice(0, 10)}`);
    }
    if (dto.notas !== undefined && dto.notas !== cotizacion.notas) {
      data.notas = dto.notas;
      cambios.push('Se actualizaron las notas de la cotización');
    }

    let listaPrecioCambio = false;
    let listaPrecio: { porcentajeAdicional: Prisma.Decimal } | null = null;
    if (dto.listaPrecioId !== undefined && dto.listaPrecioId !== cotizacion.listaPrecioId) {
      listaPrecioCambio = true;
      listaPrecio = dto.listaPrecioId ? await this.resolverListaPrecio(agenciaId, user, dto.listaPrecioId) : null;
      data.listaPrecioId = listaPrecio ? dto.listaPrecioId : null;
      cambios.push('Se cambió la lista de precios de la cotización');
    }

    if (dto.monedaId !== undefined && dto.monedaId !== cotizacion.monedaId) {
      const moneda = await this.resolverMoneda(agenciaId, dto.monedaId);
      data.monedaId = moneda?.id ?? null;
      cambios.push('Se cambió la moneda de la cotización');
    }

    if (dto.items?.length) {
      const factor =
        1 +
        Number(
          listaPrecio?.porcentajeAdicional ??
            (data.listaPrecioId === undefined && cotizacion.listaPrecioId
              ? (await this.prisma.listaPrecio.findUnique({ where: { id: cotizacion.listaPrecioId } }))
                  ?.porcentajeAdicional
              : 0) ??
            0,
        ) / 100;
      const itemsData = await this.construirItems(
        agenciaId,
        dto.items,
        factor,
        dto.cantidadPersonas ?? cotizacion.cantidadPersonas,
        dto.fechaServicio ? new Date(dto.fechaServicio) : cotizacion.fechaServicio,
      );

      // Diff línea por línea (igual que OrdenServicioHistorial) para registrar en el historial
      // qué servicios se agregaron, quitaron o cambiaron de fecha/precio, en vez de un mensaje
      // genérico. Como CotizacionItemDto no trae un id de línea, se emparejan por servicioId en
      // el mismo orden en que aparecen (si hay varias líneas del mismo servicio).
      const itemsExistentes = await this.prisma.cotizacionItem.findMany({
        where: { cotizacionId: id },
        include: { servicio: true },
        orderBy: { orden: 'asc' },
      });
      type LineaDiff = { servicioId: string; nombre: string; fecha: Date; precio: number };
      const servicioIdsNuevos = Array.from(new Set(itemsData.map((i) => i.servicioId)));
      const serviciosNuevos = await this.prisma.servicio.findMany({ where: { id: { in: servicioIdsNuevos } } });
      const nombrePorIdNuevo = new Map(serviciosNuevos.map((s) => [s.id, s.nombre]));
      const viejasNormalizadas: LineaDiff[] = itemsExistentes.map((i) => ({
        servicioId: i.servicioId,
        nombre: i.servicio.nombre,
        fecha: i.fecha,
        precio: Number(i.precioUnitario),
      }));
      const nuevasNormalizadas: LineaDiff[] = itemsData.map((i) => ({
        servicioId: i.servicioId,
        nombre: nombrePorIdNuevo.get(i.servicioId) ?? i.servicioId,
        fecha: i.fecha,
        precio: i.precioUnitario,
      }));
      const agruparPorServicio = (lista: LineaDiff[]) => {
        const mapa = new Map<string, LineaDiff[]>();
        for (const item of lista) {
          const arr = mapa.get(item.servicioId) ?? [];
          arr.push(item);
          mapa.set(item.servicioId, arr);
        }
        return mapa;
      };
      const viejasPorServicio = agruparPorServicio(viejasNormalizadas);
      const nuevasPorServicio = agruparPorServicio(nuevasNormalizadas);
      for (const sid of new Set([...viejasPorServicio.keys(), ...nuevasPorServicio.keys()])) {
        const viejas = viejasPorServicio.get(sid) ?? [];
        const nuevas = nuevasPorServicio.get(sid) ?? [];
        const nombre = viejas[0]?.nombre ?? nuevas[0]?.nombre ?? sid;
        const pares = Math.min(viejas.length, nuevas.length);
        for (let i = 0; i < pares; i++) {
          const fechaVieja = viejas[i].fecha.toISOString().slice(0, 10);
          const fechaNueva = nuevas[i].fecha.toISOString().slice(0, 10);
          if (fechaVieja !== fechaNueva) {
            cambios.push(`Se cambió la fecha de "${nombre}" de ${fechaVieja} a ${fechaNueva}`);
          }
          if (viejas[i].precio !== nuevas[i].precio) {
            cambios.push(`Se cambió el precio de "${nombre}" de ${viejas[i].precio} a ${nuevas[i].precio}`);
          }
        }
        for (let i = pares; i < viejas.length; i++) {
          cambios.push(`Se eliminó el servicio "${nombre}" del ${viejas[i].fecha.toISOString().slice(0, 10)}`);
        }
        for (let i = pares; i < nuevas.length; i++) {
          cambios.push(`Se agregó el servicio "${nombre}" el ${nuevas[i].fecha.toISOString().slice(0, 10)}`);
        }
      }

      await this.prisma.cotizacionItem.deleteMany({ where: { cotizacionId: id } });
      data.items = { create: itemsData };
    } else if (listaPrecioCambio) {
      const factor = 1 + Number(listaPrecio?.porcentajeAdicional ?? 0) / 100;
      const items = await this.prisma.cotizacionItem.findMany({
        where: { cotizacionId: id },
        include: { servicio: true },
      });
      await Promise.all(
        items.map((item) =>
          this.prisma.cotizacionItem.update({
            where: { id: item.id },
            data: { precioUnitario: Number(item.servicio.precioBase) * factor },
          }),
        ),
      );
    }

    await this.prisma.cotizacion.update({ where: { id }, data });

    if (cambios.length) {
      await this.prisma.cotizacionHistorial.createMany({
        data: cambios.map((descripcion) => ({ cotizacionId: id, usuarioId: user.userId, descripcion })),
      });
    }

    return this.findOne(agenciaId, id, user);
  }

  async cancelar(agenciaId: string, id: string, usuarioId: string) {
    const cotizacion = await this.prisma.cotizacion.findFirst({ where: { id, agenciaId } });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    const actualizada = await this.prisma.cotizacion.update({ where: { id }, data: { estado: 'CANCELADA' } });
    await this.prisma.cotizacionHistorial.create({
      data: { cotizacionId: id, usuarioId, descripcion: 'Se canceló la cotización' },
    });
    return actualizada;
  }

  /**
   * Elimina definitivamente la cotización (cascada a sus items, ver schema.prisma). Solo se
   * permite si nunca se confirmó como reserva (reservaId null); una vez que existe una reserva
   * real vinculada, la cotización debe conservarse como respaldo histórico de esa reserva.
   */
  async eliminar(agenciaId: string, id: string) {
    const cotizacion = await this.prisma.cotizacion.findFirst({ where: { id, agenciaId } });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    if (cotizacion.reservaId) {
      throw new BadRequestException('No se puede eliminar una cotización que ya se convirtió en reserva');
    }
    return this.prisma.cotizacion.delete({ where: { id } });
  }

  /**
   * Transforma la cotización en una reserva real de tipo MULTIPLE, reutilizando
   * ReservasService.create (voucher, itinerario y transacción quedan a cargo de ese método,
   * sin duplicar esa lógica aquí). El precio de cada línea se multiplica aquí por
   * item.cantidad (cantidad de pasajeros propia de esa línea, no siempre igual a
   * cotizacion.cantidadPersonas) porque las líneas MULTIPLE no se multiplican automáticamente
   * por pasajero (a diferencia de reservas de tipo SERVICIO/PLANTILLA).
   */
  async confirmar(agenciaId: string, id: string, user?: AuthenticatedUser) {
    const cotizacion = await this.prisma.cotizacion.findFirst({
      where: { id, agenciaId },
      include: { items: true },
    });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    if (cotizacion.estado === 'CANCELADA') {
      throw new BadRequestException('No se puede confirmar una cotización cancelada');
    }
    if (cotizacion.estado === 'CONFIRMADA') {
      throw new BadRequestException('Esta cotización ya fue confirmada');
    }
    if (!cotizacion.items.length) {
      throw new BadRequestException('La cotización no tiene servicios');
    }

    // La cotización solo captura datos individuales del pasajero responsable; el resto del
    // grupo (cantidadPersonas - 1) no tiene nombre propio registrado, así que se crean como
    // acompañantes con nombre genérico para que la reserva quede con la cantidad de pasajeros
    // correcta (y no solo con el responsable).
    const acompanantes = Array.from({ length: Math.max(cotizacion.cantidadPersonas - 1, 0) }, (_, i) => ({
      nombre: `Acompañante ${i + 2}`,
      tipo: TipoPasajeroDto.ADULTO,
      esResponsable: false,
    }));

    const reserva = await this.reservasService.create(agenciaId, cotizacion.vendedorId, {
      serviciosMultiples: cotizacion.items.map((item) => ({
        servicioId: item.servicioId,
        fecha: item.fecha.toISOString(),
        precio: Number(item.precioUnitario) * item.cantidad,
      })),
      pasajeros: [
        {
          nombre: cotizacion.pasajeroResponsable,
          documento: cotizacion.documentoResponsable ?? undefined,
          telefono: cotizacion.telefonoResponsable ?? undefined,
          tipo: TipoPasajeroDto.ADULTO,
          esResponsable: true,
        },
        ...acompanantes,
      ],
    });

    await this.prisma.cotizacion.update({
      where: { id },
      data: { estado: 'CONFIRMADA', reservaId: reserva.id },
    });

    await this.prisma.cotizacionHistorial.create({
      data: {
        cotizacionId: id,
        usuarioId: user?.userId ?? null,
        descripcion: `Se confirmó la cotización, se generó la reserva ${reserva.codigoReserva}`,
      },
    });

    // Genera automáticamente los links de pago (abono mínimo + 100% del total) para que el
    // cliente ya tenga cómo pagar desde que se confirma la cotización, sin que el vendedor tenga
    // que generarlos manualmente (ver LinksPagoService.generarAutomaticos). Si no se pudo generar,
    // se deja un aviso visible en el historial de la reserva en vez de fallar en silencio.
    const resultadoLinks = await this.linksPagoService.generarAutomaticos(agenciaId, reserva.id);
    if (!resultadoLinks.ok) {
      await this.prisma.reservaHistorial.create({
        data: {
          reservaId: reserva.id,
          usuarioId: user?.userId ?? null,
          descripcion: `No se pudo generar el link de pago automático al confirmar la reserva${
            resultadoLinks.motivo ? ` (${resultadoLinks.motivo})` : ''
          }. Genéralo manualmente desde esta pantalla.`,
        },
      });
    }

    return this.findOne(agenciaId, id, user);
  }

  /**
   * Genera la URL pública (para el código QR) de una cotización. El token es autoverificable
   * (HMAC, ver enlace-cotizacion-token.util) y no se persiste en BD, así el mismo QR siempre
   * refleja la versión actual de la cotización sin tener que reenviarlo tras cada actualización.
   */
  async generarEnlacePublico(agenciaId: string, id: string) {
    const cotizacion = await this.prisma.cotizacion.findFirst({
      where: { id, agenciaId },
      include: { reserva: { select: { codigoReserva: true } } },
    });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    // Título descriptivo del enlace (no afecta la redirección): pasajero responsable + teléfono +
    // código de la cotización + código de la reserva (si ya se confirmó una a partir de ella).
    const titulo = [
      cotizacion.pasajeroResponsable,
      cotizacion.telefonoResponsable,
      cotizacion.codigoCotizacion,
      cotizacion.reserva?.codigoReserva,
    ]
      .filter(Boolean)
      .join(' ');
    const token = firmarEnlaceCotizacion({ cotizacionId: id, agenciaId });
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
    // Se acorta con la misma validez que el token (90 días, ver enlace-cotizacion-token.util).
    const url = await this.linksCortosService.acortar(
      `${frontendUrl}/cotizacion-cliente/${token}`,
      new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
      titulo,
    );
    return { url, titulo };
  }

  /**
   * Vista pública de una cotización, accedida vía el enlace/QR generado en generarEnlacePublico.
   * Sin `user` (sin restricción por vendedor): el cliente debe poder verla sin sesión. Si ya tiene
   * una reserva asociada (confirmada ahora o antes, incluso desde el Back Office), se incluye
   * `urlReserva` con un enlace público ya firmado a esa reserva, para que el cliente pueda
   * seguirla sin tener que generarlo manualmente.
   */
  async cotizacionPublica(token: string) {
    const payload = verificarEnlaceCotizacion(token);
    const cotizacion = await this.prisma.cotizacion.findFirst({
      where: { id: payload.cotizacionId, agenciaId: payload.agenciaId },
      include: { ...INCLUDE_COTIZACION, agencia: { select: { logoUrl: true, nombre: true } } },
    });
    if (!cotizacion) throw new NotFoundException('Cotización no encontrada');
    const urlReserva = cotizacion.reservaId
      ? this.construirUrlReservaPublica(cotizacion.reservaId, payload.agenciaId)
      : null;
    return { ...cotizacion, urlReserva };
  }

  private construirUrlReservaPublica(reservaId: string, agenciaId: string): string {
    const tokenReserva = firmarEnlaceReserva({ reservaId, agenciaId });
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
    return `${frontendUrl}/reserva-cliente/${tokenReserva}`;
  }

  /**
   * Confirma una cotización desde su enlace público: el cliente marca el check de aceptación de
   * las condiciones de reserva (Cliente.urlTerminosCondiciones + texto fijo, ver
   * reserva-cliente/cotizacion-cliente) y la cotización se transforma en una reserva real, igual
   * que al confirmar desde el Back Office (ver `confirmar`). `aceptaCondiciones` se valida en el
   * servidor (no basta con que el frontend deshabilite el botón) y queda registrado en
   * Cotizacion.condicionesAceptadas/condicionesAceptadasEn como evidencia de consentimiento.
   */
  async confirmarPublica(token: string, aceptaCondiciones: boolean, ip?: string, userAgent?: string) {
    if (!aceptaCondiciones) {
      throw new BadRequestException('Debes aceptar las condiciones de reserva para confirmar');
    }
    const payload = verificarEnlaceCotizacion(token);
    const existente = await this.prisma.cotizacion.findFirst({
      where: { id: payload.cotizacionId, agenciaId: payload.agenciaId },
    });
    if (!existente) throw new NotFoundException('Cotización no encontrada');

    await this.prisma.cotizacion.update({
      where: { id: existente.id },
      data: {
        condicionesAceptadas: true,
        condicionesAceptadasEn: new Date(),
        ipConfirmacion: ip,
        dispositivoConfirmacion: userAgent,
      },
    });
    await this.confirmar(payload.agenciaId, existente.id);
    return this.cotizacionPublica(token);
  }
}
