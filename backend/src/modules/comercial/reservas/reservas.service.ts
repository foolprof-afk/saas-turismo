import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { VouchersService } from '../vouchers/vouchers.service';
import { CreateReservaDto } from './dto/create-reserva.dto';
import { UpdateReservaDto } from './dto/update-reserva.dto';
import { ConfirmarReservaDto } from './dto/confirmar-reserva.dto';
import {
  calcularAbonado,
  calcularMontoImpuesto,
  calcularSaldoPendiente,
  convertirAPrincipal,
  convertirMonto,
  desglosePorMoneda,
  monedaReservaDe,
  MonedaPrincipalInfo,
  MontoPorMoneda,
} from '../../../common/utils/reserva-montos.util';
import { resolverVendedorIdsPermitidos } from '../../../common/utils/visibilidad.util';
import { AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { firmarEnlaceCliente, verificarEnlaceCliente } from '../../../common/utils/enlace-cliente-token.util';
import { firmarEnlaceReserva, verificarEnlaceReserva } from '../../../common/utils/enlace-reserva-token.util';
import { LinksCortosService } from '../../links-cortos/links-cortos.service';
import { LinksPagoService } from '../../finanzas/links-pago/links-pago.service';

const MS_POR_DIA = 24 * 60 * 60 * 1000;

const INCLUDE_ITINERARIO_MONTOS = {
  dias: { include: { servicios: { include: { moneda: true } } } },
} as const;

export interface FiltrosReserva {
  estado?: string;
  codigoReserva?: string;
  // Búsqueda libre por nombre o teléfono del pasajero/cliente: cuando se usa, tiene prioridad
  // absoluta sobre el resto de los filtros (ver construirWhere).
  q?: string;
  vendedorId?: string;
  clienteId?: string;
  fechaInicio?: string;
  fechaFin?: string;
  sortBy?: 'fecha' | 'nombre';
  sortDir?: 'asc' | 'desc';
}

@Injectable()
export class ReservasService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly vouchersService: VouchersService,
    private readonly linksCortosService: LinksCortosService,
    private readonly linksPagoService: LinksPagoService,
  ) {}

  /**
   * Si se especifica codigoReserva, se busca por coincidencia parcial y se ignora el rango
   * de fechas (no tiene sentido acotar por fecha una búsqueda por código específico), pero
   * el resto de filtros (estado, vendedor) se siguen aplicando en conjunto.
   *
   * vendedorIdsPermitidos: null si el usuario es admin (sin restricción); si no, la lista de
   * ids de vendedor cuyas reservas puede ver (el mismo + usuarios visibles asignados). Si se
   * pide un vendedorId puntual fuera de esa lista, se rechaza.
   */
  private construirWhere(
    agenciaId: string,
    filtros: FiltrosReserva = {},
    vendedorIdsPermitidos: string[] | null = null,
  ): Prisma.ReservaWhereInput {
    // Búsqueda por nombre/teléfono (q) tiene prioridad absoluta: se ignoran código, estado,
    // vendedor y rango de fechas, así no hay que "limpiar" los demás filtros primero para
    // poder encontrar una reserva por estos datos. La restricción de visibilidad por vendedor
    // (vendedorIdsPermitidos) sí se mantiene siempre, es de seguridad, no un filtro de búsqueda.
    if (filtros.q) {
      const q = filtros.q.trim();
      return {
        agenciaId,
        ...(vendedorIdsPermitidos ? { vendedorId: { in: vendedorIdsPermitidos } } : {}),
        OR: [
          { codigoReserva: { contains: q, mode: 'insensitive' } },
          { cliente: { nombre: { contains: q, mode: 'insensitive' } } },
          {
            pasajeros: {
              some: {
                OR: [
                  { nombre: { contains: q, mode: 'insensitive' } },
                  { telefono: { contains: q, mode: 'insensitive' } },
                ],
              },
            },
          },
        ],
      };
    }

    const where: Prisma.ReservaWhereInput = { agenciaId };

    if (filtros.codigoReserva) {
      where.codigoReserva = { contains: filtros.codigoReserva, mode: 'insensitive' };
    }
    if (filtros.estado) where.estado = filtros.estado as Prisma.EnumEstadoReservaFilter['equals'];
    if (filtros.vendedorId) {
      if (vendedorIdsPermitidos && !vendedorIdsPermitidos.includes(filtros.vendedorId)) {
        throw new ForbiddenException('No tienes permiso para ver las reservas de ese vendedor');
      }
      where.vendedorId = filtros.vendedorId;
    } else if (vendedorIdsPermitidos) {
      where.vendedorId = { in: vendedorIdsPermitidos };
    }
    if (filtros.clienteId) where.clienteId = filtros.clienteId;
    if (!filtros.codigoReserva && (filtros.fechaInicio || filtros.fechaFin)) {
      where.fechaServicioInicio = {
        ...(filtros.fechaInicio ? { gte: new Date(filtros.fechaInicio) } : {}),
        // Se agrega T23:59:59.999 para que fechaFin incluya todo el día, no solo su medianoche
        // (new Date("YYYY-MM-DD") sin hora cae en las 00:00, excluyendo el resto del día).
        ...(filtros.fechaFin ? { lte: new Date(`${filtros.fechaFin}T23:59:59.999`) } : {}),
      };
    }
    return where;
  }

  /**
   * Moneda marcada como principal en el mantenedor de monedas: todos los cuadres/pagos se
   * normalizan a esta moneda usando la tasaCambio de cada moneda. Si no hay ninguna marcada
   * como principal, se retorna null y los totales convertidos simplemente no se calculan.
   */
  private async obtenerMonedaPrincipal(agenciaId: string): Promise<MonedaPrincipalInfo | null> {
    const moneda = await this.prisma.moneda.findFirst({ where: { agenciaId, esPrincipal: true } });
    if (!moneda) return null;
    return { id: moneda.id, codigo: moneda.codigo, simbolo: moneda.simbolo, tasaCambio: Number(moneda.tasaCambio) };
  }

  /**
   * Convierte el saldo pendiente TOTAL de una reserva (ya desglosado por moneda por
   * calcularSaldoPendiente, sin fraccionar artificialmente) a una moneda de destino específica,
   * pasando por la moneda principal de la agencia como puente (misma convención que
   * convertirAPrincipal/convertirMonto). Se usa para sugerir el monto por defecto de un pago y
   * para no comparar solo contra el saldo de la moneda del pago en particular cuando los
   * servicios o abonos previos están repartidos en más de una moneda (eso subestimaría el saldo
   * real: ver el comentario en `confirmar`). Si no hay moneda principal configurada, no hay cómo
   * convertir entre monedas y se cae de vuelta al saldo de esa moneda en particular, si existe.
   */
  private saldoPendienteConvertido(
    saldo: MontoPorMoneda[],
    monedaPrincipal: MonedaPrincipalInfo | null,
    destino: MonedaPrincipalInfo,
  ): number | undefined {
    if (!monedaPrincipal) {
      return saldo.find((s) => s.monedaId === destino.id)?.total;
    }
    const totalPrincipal = convertirAPrincipal(saldo, monedaPrincipal)?.total ?? 0;
    return convertirMonto(totalPrincipal, monedaPrincipal.tasaCambio, destino.tasaCambio);
  }

  /**
   * Convierte un monto entre dos monedas de la agencia usando la tasaCambio oficial de cada
   * una (configurada en el mantenedor de Monedas, relativa a la moneda principal; ver
   * convertirMonto). Se usa para comparar un precio mínimo establecido en la moneda propia de
   * un servicio/plantilla contra un monto ingresado en una moneda distinta elegida libremente
   * por el vendedor, evitando que un precio mínimo quede mal aplicado por no convertirlo. Si
   * alguna moneda no se especifica o no se encuentra, se retorna el monto sin convertir.
   */
  private async convertirEntreMonedas(
    agenciaId: string,
    monto: number,
    monedaOrigenId: string | null | undefined,
    monedaDestinoId: string | null | undefined,
  ): Promise<number> {
    if (!monedaOrigenId || !monedaDestinoId || monedaOrigenId === monedaDestinoId) return monto;
    const [origen, destino] = await Promise.all([
      this.prisma.moneda.findFirst({ where: { id: monedaOrigenId, agenciaId } }),
      this.prisma.moneda.findFirst({ where: { id: monedaDestinoId, agenciaId } }),
    ]);
    if (!origen || !destino) return monto;
    return convertirMonto(monto, Number(origen.tasaCambio), Number(destino.tasaCambio));
  }

  async findAll(agenciaId: string, skip = 0, take = 20, filtros: FiltrosReserva = {}, user?: AuthenticatedUser) {
    const vendedorIdsPermitidos = user ? await resolverVendedorIdsPermitidos(this.prisma, user) : null;
    const sortDir = filtros.sortDir ?? 'desc';
    const orderBy: Prisma.ReservaOrderByWithRelationInput =
      filtros.sortBy === 'fecha'
        ? { fechaServicioInicio: sortDir }
        : filtros.sortBy === 'nombre'
          ? { cliente: { nombre: sortDir } }
          : { createdAt: 'desc' };
    const [reservas, monedaPrincipal] = await Promise.all([
      this.prisma.reserva.findMany({
        where: this.construirWhere(agenciaId, filtros, vendedorIdsPermitidos),
        include: {
          cliente: true,
          vendedor: true,
          voucher: true,
          pasajeros: true,
          moneda: true,
          itinerario: { include: INCLUDE_ITINERARIO_MONTOS },
          pagos: { include: { moneda: true }, orderBy: { fecha: 'asc' } },
        },
        skip,
        take,
        orderBy,
      }),
      this.obtenerMonedaPrincipal(agenciaId),
    ]);
    return reservas.map((r) => {
      const montos = desglosePorMoneda(r);
      return { ...r, montos, totalPrincipal: convertirAPrincipal(montos, monedaPrincipal) };
    });
  }

  /**
   * Cuadre de caja: listado + totales por vendedor y por moneda, para liquidaciones diarias
   * o por rango de fechas. Los totales se agrupan por moneda porque sumar montos de distintas
   * monedas en un solo número no refleja el dinero real disponible en caja. Las reservas de
   * tipo MULTIPLE aportan un monto por cada línea de servicio (pueden caer en más de una moneda).
   * Adicionalmente se calcula totalGeneral: la suma de todo convertida a la moneda marcada como
   * principal en el mantenedor de monedas (usando la tasaCambio de cada moneda), para tener un
   * único número de referencia sin importar en qué moneda se cobró cada reserva.
   */
  async cuadre(agenciaId: string, filtros: FiltrosReserva = {}, user?: AuthenticatedUser) {
    const vendedorIdsPermitidos = user ? await resolverVendedorIdsPermitidos(this.prisma, user) : null;
    const [reservas, monedaPrincipal] = await Promise.all([
      this.prisma.reserva.findMany({
        where: this.construirWhere(agenciaId, filtros, vendedorIdsPermitidos),
        include: {
          cliente: true,
          vendedor: true,
          formaPago: true,
          pagos: true,
          moneda: true,
          itinerario: { include: INCLUDE_ITINERARIO_MONTOS },
        },
        orderBy: { fechaServicioInicio: 'asc' },
      }),
      this.obtenerMonedaPrincipal(agenciaId),
    ]);

    const porVendedorMoneda = new Map<
      string,
      {
        vendedorId: string;
        vendedorNombre: string;
        monedaId: string;
        monedaCodigo: string;
        monedaSimbolo: string;
        tasaCambio: number;
        total: number;
        cantidad: number;
      }
    >();
    const porMoneda = new Map<
      string,
      {
        monedaId: string;
        monedaCodigo: string;
        monedaSimbolo: string;
        tasaCambio: number;
        total: number;
        cantidad: number;
      }
    >();

    for (const reserva of reservas) {
      for (const monto of desglosePorMoneda(reserva)) {
        const claveVendedorMoneda = `${reserva.vendedorId}:${monto.monedaId}`;
        const entryVendedor = porVendedorMoneda.get(claveVendedorMoneda) ?? {
          vendedorId: reserva.vendedorId,
          vendedorNombre: reserva.vendedor.nombre,
          monedaId: monto.monedaId,
          monedaCodigo: monto.monedaCodigo,
          monedaSimbolo: monto.monedaSimbolo,
          tasaCambio: monto.tasaCambio,
          total: 0,
          cantidad: 0,
        };
        entryVendedor.total += monto.total;
        entryVendedor.cantidad += 1;
        porVendedorMoneda.set(claveVendedorMoneda, entryVendedor);

        const entryMoneda = porMoneda.get(monto.monedaId) ?? {
          monedaId: monto.monedaId,
          monedaCodigo: monto.monedaCodigo,
          monedaSimbolo: monto.monedaSimbolo,
          tasaCambio: monto.tasaCambio,
          total: 0,
          cantidad: 0,
        };
        entryMoneda.total += monto.total;
        entryMoneda.cantidad += 1;
        porMoneda.set(monto.monedaId, entryMoneda);
      }
    }

    const porMonedaArr = Array.from(porMoneda.values());

    return {
      reservas,
      monedaPrincipal,
      porMoneda: porMonedaArr,
      porVendedor: Array.from(porVendedorMoneda.values()),
      totalGeneral: convertirAPrincipal(porMonedaArr, monedaPrincipal),
    };
  }

  /**
   * Vista de calendario: una entrada por cada día de itinerario con servicios dentro del mes
   * solicitado (no por reserva), para que una reserva de varios días aparezca en cada día que
   * realmente tiene actividad. Respeta la misma visibilidad por vendedor que el resto del
   * módulo (admin ve todo, vendedor ve lo propio + usuariosVisibles asignados en Usuarios).
   */
  async calendario(agenciaId: string, anio: number, mes: number, user?: AuthenticatedUser) {
    const vendedorIdsPermitidos = user ? await resolverVendedorIdsPermitidos(this.prisma, user) : null;
    const inicioMes = new Date(Date.UTC(anio, mes - 1, 1));
    const finMes = new Date(Date.UTC(anio, mes, 1));
    const monedaPrincipal = await this.obtenerMonedaPrincipal(agenciaId);

    const dias = await this.prisma.itinerarioDia.findMany({
      where: {
        fecha: { gte: inicioMes, lt: finMes },
        itinerario: {
          reserva: {
            agenciaId,
            estado: { not: 'CANCELADA' },
            ...(vendedorIdsPermitidos ? { vendedorId: { in: vendedorIdsPermitidos } } : {}),
          },
        },
      },
      include: {
        servicios: { include: { servicio: true } },
        itinerario: {
          include: {
            reserva: {
              include: {
                cliente: true,
                pasajeros: true,
                pagos: { include: { moneda: true } },
                moneda: true,
                itinerario: { include: { dias: { include: { servicios: { include: { moneda: true } } } } } },
              },
            },
          },
        },
      },
      orderBy: { fecha: 'asc' },
    });

    // Reserva y OrdenServicio son modelos independientes (no hay FK entre ellos, ver schema.prisma
    // §COMPRAS): la única forma de saber si algún servicio de la reserva ya fue pedido a un
    // proveedor es cruzando servicioId + fecha dentro de la misma agencia, igual que hace
    // OrdenesServicioService.calendario en sentido inverso. Es una correlación heurística (podría
    // dar falso positivo si dos reservas distintas comparten el mismo servicio el mismo día), pero
    // es la única señal disponible sin agregar una FK nueva.
    const servicioIds = [...new Set(dias.flatMap((dia) => dia.servicios.map((s) => s.servicioId)))];
    const ordenesDelMes = servicioIds.length
      ? await this.prisma.ordenServicioItem.findMany({
          where: {
            servicioId: { in: servicioIds },
            fechaServicio: { gte: inicioMes, lt: finMes },
            ordenServicio: { agenciaId, estado: { not: 'ANULADA' } },
          },
          include: { ordenServicio: { include: { proveedor: true } } },
        })
      : [];
    const proveedoresPorClave = new Map<string, Set<string>>();
    for (const item of ordenesDelMes) {
      const clave = `${item.servicioId}_${item.fechaServicio.toISOString().slice(0, 10)}`;
      if (!proveedoresPorClave.has(clave)) proveedoresPorClave.set(clave, new Set());
      proveedoresPorClave.get(clave)!.add(item.ordenServicio.proveedor.nombre);
    }
    // El match servicio+fecha se hace línea por línea, pero se agrega por reservaId: si cualquier
    // servicio de la reserva (en cualquiera de sus días) ya tiene orden a un proveedor, esa
    // reserva se muestra como asignada en TODAS sus entradas del calendario, no solo en el día
    // puntual que matcheó (no importa en cuál de sus varios servicios esté la orden).
    const proveedoresPorReserva = new Map<string, Set<string>>();
    for (const dia of dias) {
      const reservaId = dia.itinerario.reserva.id;
      const claveDia = dia.fecha.toISOString().slice(0, 10);
      for (const s of dia.servicios) {
        const encontrados = proveedoresPorClave.get(`${s.servicioId}_${claveDia}`);
        if (!encontrados) continue;
        if (!proveedoresPorReserva.has(reservaId)) proveedoresPorReserva.set(reservaId, new Set());
        encontrados.forEach((p) => proveedoresPorReserva.get(reservaId)!.add(p));
      }
    }

    return dias.map((dia) => {
      const reserva = dia.itinerario.reserva;
      const responsable = reserva.pasajeros.find((p) => p.esResponsable);
      // Estado de pago: solo relevante para reservas CONFIRMADA (ver docstring de color en el
      // frontend). Sin pagos registrados se deja el mismo color de siempre; con saldo pendiente
      // se marca aparte para distinguirla de una pagada por completo. El pago puede registrarse
      // en una moneda distinta a la de las líneas del itinerario (p. ej. reserva en USD pagada en
      // GTQ), así que el saldo se compara convirtiendo todo a la moneda principal de la agencia
      // (igual que en findOne), en vez de comparar por moneda, que daría un falso "pendiente" en
      // la moneda de la reserva y un falso sobrepago en la moneda del pago.
      const totalAbonado = calcularAbonado(reserva.pagos);
      const totalPrincipal = convertirAPrincipal(desglosePorMoneda(reserva), monedaPrincipal);
      const totalAbonadoPrincipal = convertirAPrincipal(totalAbonado, monedaPrincipal);
      const estadoPago =
        reserva.estado === 'CONFIRMADA' && totalAbonado.length > 0 && totalPrincipal
          ? totalPrincipal.total - (totalAbonadoPrincipal?.total ?? 0) > 0.01
            ? 'PENDIENTE_SALDO'
            : 'PAGADO'
          : null;
      const proveedores = proveedoresPorReserva.get(reserva.id) ?? new Set<string>();
      return {
        fecha: dia.fecha,
        reservaId: reserva.id,
        codigoReserva: reserva.codigoReserva,
        estado: reserva.estado,
        estadoPago,
        clienteNombre: responsable?.nombre ?? reserva.cliente.nombre,
        servicios: dia.servicios.map((s) => s.servicio.nombre),
        // Proveedor(es) a quien ya se le emitió una orden de servicio para este día (ver
        // correlación heurística arriba). Vacío = aún no se ha pedido a ningún proveedor.
        proveedores: [...proveedores],
      };
    });
  }

  async findOne(agenciaId: string, id: string, user?: AuthenticatedUser) {
    const vendedorIdsPermitidos = user ? await resolverVendedorIdsPermitidos(this.prisma, user) : null;
    const reserva = await this.prisma.reserva.findFirst({
      where: {
        id,
        agenciaId,
        ...(vendedorIdsPermitidos ? { vendedorId: { in: vendedorIdsPermitidos } } : {}),
      },
      include: {
        cliente: true,
        agencia: { select: { logoUrl: true } },
        vendedor: true,
        pasajeros: true,
        voucher: true,
        moneda: true,
        pagos: { include: { moneda: true } },
        itinerario: {
          include: {
            dias: {
              include: { servicios: { include: { servicio: { include: { moneda: true } }, moneda: true } } },
            },
          },
        },
        // Fallback: si la reserva no tiene notas propias, se muestran las de la cotización de
        // origen (muchas reservas nacen de una cotización que ya documentaba acuerdos/instrucciones).
        cotizacion: { select: { notas: true } },
        historial: { include: { usuario: { select: { nombre: true } } }, orderBy: { fecha: 'desc' } },
      },
    });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');
    const montos = desglosePorMoneda(reserva);
    const monedaPrincipal = await this.obtenerMonedaPrincipal(agenciaId);
    const totalAbonado = calcularAbonado(reserva.pagos);
    const saldoPendiente = calcularSaldoPendiente(montos, totalAbonado);
    return {
      ...reserva,
      montos,
      totalPrincipal: convertirAPrincipal(montos, monedaPrincipal),
      totalAbonado,
      totalAbonadoPrincipal: convertirAPrincipal(totalAbonado, monedaPrincipal),
      saldoPendiente,
      saldoPendientePrincipal: convertirAPrincipal(saldoPendiente, monedaPrincipal),
    };
  }

  private generarCodigoReserva(): string {
    return `RES-${randomBytes(4).toString('hex').toUpperCase()}`;
  }

  /**
   * Cliente = identidad comercial bajo la cual vende el usuario logueado (no se elige a mano,
   * ver arquitectura-backend.md). Si el usuario aún no tiene un Cliente vinculado, se crea uno
   * automáticamente usando su nombre.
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
   * Crea la reserva en uno de tres modos, mutuamente excluyentes:
   * - servicioId: un solo servicio puntual (tour/traslado), un solo día.
   * - plantillaItinerarioId: clona una plantilla (varios días/servicios) con fechas concretas.
   * - serviciosMultiples: combinación libre armada por el vendedor; cada línea puede tener su
   *   propia fecha/hora/precio y usa la moneda del servicio (no hay una moneda única de reserva).
   * Todo ocurre en una transacción para garantizar atomicidad (ver arquitectura-backend.md).
   */
  async create(agenciaId: string, vendedorId: string, dto: CreateReservaDto) {
    const modosProvistos =
      (dto.servicioId ? 1 : 0) +
      (dto.plantillaItinerarioId ? 1 : 0) +
      (dto.serviciosMultiples?.length ? 1 : 0);
    if (modosProvistos !== 1) {
      throw new BadRequestException(
        'Debes elegir exactamente un tipo de reserva: un servicio individual, una plantilla de itinerario o servicios múltiples',
      );
    }

    let plantilla: {
      dias: { numeroDia: number; servicios: { servicioId: string; horaInicio: string }[] }[];
    } | null = null;
    let servicio: { id: string } | null = null;
    let lineasMultiples: {
      servicio: { id: string; nombre: string; monedaId: string };
      fecha: Date;
      horaInicio: string;
      precio: number;
    }[] = [];
    let tipo: 'SERVICIO' | 'PLANTILLA' | 'MULTIPLE' = 'SERVICIO';
    let fechaInicio: Date;
    let fechaFin: Date;
    let total: number | null = null;
    let monedaId: string | null = null;

    if (dto.serviciosMultiples?.length) {
      tipo = 'MULTIPLE';
      for (const linea of dto.serviciosMultiples) {
        const s = await this.prisma.servicio.findFirst({ where: { id: linea.servicioId, agenciaId } });
        if (!s) throw new NotFoundException(`Servicio no encontrado: ${linea.servicioId}`);
        const precioMinimo = Number(s.precioBase);
        const precio = linea.precio ?? precioMinimo;
        if (precio < precioMinimo) {
          throw new BadRequestException(
            `El precio de "${s.nombre}" no puede ser menor al precio establecido (${precioMinimo})`,
          );
        }
        lineasMultiples.push({
          servicio: { id: s.id, nombre: s.nombre, monedaId: s.monedaId },
          fecha: new Date(linea.fecha),
          horaInicio: linea.horaInicio ?? '00:00',
          precio,
        });
      }
      const fechas = lineasMultiples.map((l) => l.fecha.getTime());
      fechaInicio = new Date(Math.min(...fechas));
      fechaFin = new Date(Math.max(...fechas));
    } else {
      if (!dto.fechaServicioInicio) {
        throw new BadRequestException('fechaServicioInicio es obligatoria');
      }
      if (!dto.monedaId) {
        throw new BadRequestException('monedaId es obligatorio');
      }
      fechaInicio = new Date(dto.fechaServicioInicio);
      fechaFin = dto.fechaServicioFin ? new Date(dto.fechaServicioFin) : fechaInicio;
      if (fechaFin < fechaInicio) {
        throw new BadRequestException('fechaServicioFin no puede ser anterior a fechaServicioInicio');
      }

      let precioEstablecido = 0;
      let monedaOrigenId: string | null = null;
      if (dto.plantillaItinerarioId) {
        tipo = 'PLANTILLA';
        const plantillaEncontrada = await this.prisma.plantillaItinerario.findFirst({
          where: { id: dto.plantillaItinerarioId, agenciaId },
          include: {
            dias: { include: { servicios: { include: { servicio: true } } }, orderBy: { numeroDia: 'asc' } },
          },
        });
        if (!plantillaEncontrada) throw new NotFoundException('Plantilla de itinerario no encontrada');
        plantilla = plantillaEncontrada;
        precioEstablecido =
          plantillaEncontrada.dias.reduce(
            (acc, dia) => acc + dia.servicios.reduce((s, item) => s + Number(item.servicio.precioBase), 0),
            0,
          ) * dto.pasajeros.length;
        monedaOrigenId = plantillaEncontrada.dias[0]?.servicios[0]?.servicio.monedaId ?? null;
      } else {
        tipo = 'SERVICIO';
        const servicioEncontrado = await this.prisma.servicio.findFirst({
          where: { id: dto.servicioId, agenciaId },
        });
        if (!servicioEncontrado) throw new NotFoundException('Servicio no encontrado');
        servicio = servicioEncontrado;
        precioEstablecido = Number(servicioEncontrado.precioBase) * dto.pasajeros.length;
        monedaOrigenId = servicioEncontrado.monedaId;
      }

      // El precio establecido está en la moneda propia del servicio/plantilla; se convierte a
      // la moneda elegida por el vendedor (dto.monedaId) usando la tasaCambio oficial de cada
      // una antes de comparar, para no exigir (o permitir) un mínimo incorrecto cuando el
      // vendedor cambia la moneda de la reserva.
      const precioEstablecidoEnMonedaElegida = await this.convertirEntreMonedas(
        agenciaId,
        precioEstablecido,
        monedaOrigenId,
        dto.monedaId,
      );
      if (dto.precioLiquidado !== undefined && dto.precioLiquidado < precioEstablecidoEnMonedaElegida) {
        throw new BadRequestException(
          `El precio a liquidar no puede ser menor al precio establecido (${precioEstablecidoEnMonedaElegida.toFixed(2)})`,
        );
      }
      total = dto.precioLiquidado ?? precioEstablecidoEnMonedaElegida;
      monedaId = dto.monedaId;
    }

    const cliente = await this.resolverClientePropio(agenciaId, vendedorId);

    // Toda reserva debe tener exactamente un responsable; si el vendedor no marcó a nadie,
    // se asume responsable al primer pasajero de la lista.
    const hayResponsable = dto.pasajeros.some((p) => p.esResponsable);
    const pasajerosData = dto.pasajeros.map((p, i) => ({
      ...p,
      esResponsable: hayResponsable ? Boolean(p.esResponsable) : i === 0,
    }));

    const reserva = await this.prisma.$transaction(async (tx) => {
      const nuevaReserva = await tx.reserva.create({
        data: {
          agenciaId,
          clienteId: cliente.id,
          vendedorId,
          codigoReserva: this.generarCodigoReserva(),
          tipo,
          fechaServicioInicio: fechaInicio,
          fechaServicioFin: fechaFin,
          horaServicio: tipo === 'MULTIPLE' ? undefined : dto.horaServicio,
          total: total ?? undefined,
          monedaId: monedaId ?? undefined,
          plantillaItinerarioId: dto.plantillaItinerarioId,
          servicioId: dto.servicioId,
          notas: dto.notas,
          pasajeros: { create: pasajerosData },
        },
      });

      await tx.reservaHistorial.create({
        data: { reservaId: nuevaReserva.id, usuarioId: vendedorId, descripcion: 'Se creó la reserva' },
      });

      if (plantilla) {
        await tx.itinerario.create({
          data: {
            reservaId: nuevaReserva.id,
            dias: {
              create: plantilla.dias.map((dia) => ({
                numeroDia: dia.numeroDia,
                fecha: new Date(fechaInicio.getTime() + (dia.numeroDia - 1) * MS_POR_DIA),
                servicios: {
                  create: dia.servicios.map((s) => ({
                    servicioId: s.servicioId,
                    horaInicio: s.horaInicio,
                  })),
                },
              })),
            },
          },
        });
      } else if (servicio) {
        await tx.itinerario.create({
          data: {
            reservaId: nuevaReserva.id,
            dias: {
              create: [
                {
                  numeroDia: 1,
                  fecha: fechaInicio,
                  servicios: {
                    create: [{ servicioId: servicio.id, horaInicio: dto.horaServicio ?? '00:00' }],
                  },
                },
              ],
            },
          },
        });
      } else if (lineasMultiples.length > 0) {
        // Un día de itinerario por cada fecha distinta (varias líneas pueden compartir fecha).
        const fechasUnicas = Array.from(new Set(lineasMultiples.map((l) => l.fecha.getTime()))).sort(
          (a, b) => a - b,
        );
        await tx.itinerario.create({
          data: {
            reservaId: nuevaReserva.id,
            dias: {
              create: fechasUnicas.map((fechaTime, idx) => ({
                numeroDia: idx + 1,
                fecha: new Date(fechaTime),
                servicios: {
                  create: lineasMultiples
                    .filter((l) => l.fecha.getTime() === fechaTime)
                    .map((l) => ({
                      servicioId: l.servicio.id,
                      horaInicio: l.horaInicio,
                      precio: l.precio,
                      monedaId: l.servicio.monedaId,
                    })),
                },
              })),
            },
          },
        });
      }

      return nuevaReserva;
    });

    await this.vouchersService.generar(reserva.id, agenciaId, reserva.codigoReserva, fechaFin);

    return this.findOne(agenciaId, reserva.id);
  }

  /**
   * Actualiza fecha, hora, precio, moneda, pasajeros y (en reservas MULTIPLE) las líneas del
   * itinerario. Permitido mientras la reserva está PENDIENTE o CONFIRMADA; no se permite en
   * CANCELADA ni OPERADA. Una vez CONFIRMADA ya existe un Pago con un monto/moneda concretos,
   * así que en ese estado no se permite cambiar precio ni moneda. Para itinerarios MULTIPLE
   * confirmados sí se permite reprogramar las fechas/horas de cada línea (útil para organizar
   * los días sin afectar lo ya cobrado), pero no agregar/quitar líneas ni cambiar el servicio o
   * el precio de cada una (eso dejaría el pago desalineado); ver validación más abajo. No permite
   * cambiar el tipo de reserva ni el servicio o plantilla elegidos (eso es una decisión de
   * creación, no de edición).
   */
  async actualizar(agenciaId: string, id: string, usuarioId: string, dto: UpdateReservaDto) {
    const reserva = await this.prisma.reserva.findFirst({ where: { id, agenciaId } });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');
    if (reserva.estado === 'CANCELADA' || reserva.estado === 'OPERADA') {
      throw new BadRequestException('No se pueden modificar reservas canceladas u operadas');
    }

    const pagoRegistrado = reserva.estado === 'CONFIRMADA';
    if (pagoRegistrado && (dto.precioLiquidado !== undefined || dto.monedaId)) {
      throw new BadRequestException(
        'Esta reserva ya tiene un pago registrado: no se puede cambiar el precio ni la moneda',
      );
    }
    // Se obtienen una sola vez las líneas actuales del itinerario MULTIPLE (con el nombre del
    // servicio), tanto para la validación de "confirmada" de abajo como para el diff línea por
    // línea que registra el historial más adelante (ver cambios.push en el bloque MULTIPLE).
    let lineasActualesMultiple: {
      servicioId: string;
      fecha: Date;
      horaInicio: string;
      precio: Prisma.Decimal | null;
      servicio: { nombre: string };
    }[] = [];
    if (reserva.tipo === 'MULTIPLE' && dto.serviciosMultiples?.length) {
      const itinerarioActual = await this.prisma.itinerario.findFirst({
        where: { reservaId: id },
        include: { dias: { include: { servicios: { include: { servicio: true } } }, orderBy: { numeroDia: 'asc' } } },
      });
      lineasActualesMultiple = (itinerarioActual?.dias ?? []).flatMap((dia) =>
        dia.servicios.map((s) => ({ ...s, fecha: dia.fecha })),
      );
    }

    if (pagoRegistrado && reserva.tipo === 'MULTIPLE' && dto.serviciosMultiples?.length) {
      // Confirmada: solo se permite reprogramar fecha/hora de cada línea, no el servicio ni el
      // precio (eso dejaría el pago desalineado) ni agregar/quitar líneas.
      if (lineasActualesMultiple.length !== dto.serviciosMultiples.length) {
        throw new BadRequestException(
          'Esta reserva ya tiene un pago registrado: no se pueden agregar ni quitar servicios del itinerario, solo reprogramar sus fechas y horas',
        );
      }
      dto.serviciosMultiples.forEach((linea, i) => {
        const actual = lineasActualesMultiple[i];
        const precioCoincide = linea.precio === undefined || Number(linea.precio) === Number(actual.precio);
        if (linea.servicioId !== actual.servicioId || !precioCoincide) {
          throw new BadRequestException(
            'Esta reserva ya tiene un pago registrado: no se puede cambiar el servicio ni el precio, solo la fecha y la hora',
          );
        }
      });
    }

    const data: Prisma.ReservaUncheckedUpdateInput = {};
    const cambios: string[] = [];
    // Las notas no afectan pagos ni montos: se pueden editar en cualquier estado no
    // cancelado/operado. Se asigna directo (sin "|| undefined") para no perder un borrado
    // explícito de las notas (enviar "" debe limpiar el campo, no dejarlo intacto).
    if (dto.notas !== undefined && dto.notas !== reserva.notas) {
      data.notas = dto.notas;
      cambios.push('Se actualizaron las notas de la reserva');
    }
    let fechaInicio = reserva.fechaServicioInicio;
    let fechaFin = reserva.fechaServicioFin;

    if (reserva.tipo === 'MULTIPLE' && dto.serviciosMultiples?.length) {
      const lineasMultiples: {
        servicio: { id: string; monedaId: string; nombre: string };
        fecha: Date;
        horaInicio: string;
        precio: number;
      }[] = [];
      for (const linea of dto.serviciosMultiples) {
        const s = await this.prisma.servicio.findFirst({ where: { id: linea.servicioId, agenciaId } });
        if (!s) throw new NotFoundException(`Servicio no encontrado: ${linea.servicioId}`);
        const precioMinimo = Number(s.precioBase);
        const precio = linea.precio ?? precioMinimo;
        // Si la reserva ya está confirmada (con pago registrado), el precio queda congelado al
        // momento del pago (ver validación de arriba, que ya exige que coincida con el precio
        // original de la línea): no se vuelve a comparar contra el precioBase actual del
        // servicio, que pudo haber subido desde entonces y rechazaría una reprogramación
        // legítima de fecha/hora sin tocar el precio.
        if (!pagoRegistrado && precio < precioMinimo) {
          throw new BadRequestException(
            `El precio de "${s.nombre}" no puede ser menor al precio establecido (${precioMinimo})`,
          );
        }
        lineasMultiples.push({
          servicio: { id: s.id, monedaId: s.monedaId, nombre: s.nombre },
          fecha: new Date(linea.fecha),
          horaInicio: linea.horaInicio ?? '00:00',
          precio,
        });
      }
      const fechas = lineasMultiples.map((l) => l.fecha.getTime());
      fechaInicio = new Date(Math.min(...fechas));
      fechaFin = new Date(Math.max(...fechas));
      data.fechaServicioInicio = fechaInicio;
      data.fechaServicioFin = fechaFin;

      await this.prisma.itinerario.deleteMany({ where: { reservaId: id } });
      const fechasUnicas = Array.from(new Set(lineasMultiples.map((l) => l.fecha.getTime()))).sort(
        (a, b) => a - b,
      );
      await this.prisma.itinerario.create({
        data: {
          reservaId: id,
          dias: {
            create: fechasUnicas.map((fechaTime, idx) => ({
              numeroDia: idx + 1,
              fecha: new Date(fechaTime),
              servicios: {
                create: lineasMultiples
                  .filter((l) => l.fecha.getTime() === fechaTime)
                  .map((l) => ({
                    servicioId: l.servicio.id,
                    horaInicio: l.horaInicio,
                    precio: l.precio,
                    monedaId: l.servicio.monedaId,
                  })),
              },
            })),
          },
        },
      });
      // Diff línea por línea (igual que OrdenServicioHistorial): se registra qué servicios se
      // agregaron, quitaron o cambiaron de fecha/precio, en vez de un mensaje genérico. Como las
      // líneas de itinerario no traen un id propio enviado por el cliente, se emparejan por
      // servicioId en el mismo orden en que aparecen (si hay varias líneas del mismo servicio).
      type LineaDiff = { servicioId: string; nombre: string; fecha: Date; precio: number };
      const viejasNormalizadas: LineaDiff[] = lineasActualesMultiple.map((l) => ({
        servicioId: l.servicioId,
        nombre: l.servicio.nombre,
        fecha: l.fecha,
        precio: Number(l.precio),
      }));
      const nuevasNormalizadas: LineaDiff[] = lineasMultiples.map((l) => ({
        servicioId: l.servicio.id,
        nombre: l.servicio.nombre,
        fecha: l.fecha,
        precio: l.precio,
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
    } else {
      if (dto.fechaServicioInicio) fechaInicio = new Date(dto.fechaServicioInicio);
      fechaFin = dto.fechaServicioFin
        ? new Date(dto.fechaServicioFin)
        : dto.fechaServicioInicio
          ? fechaInicio
          : fechaFin;
      if (fechaFin < fechaInicio) {
        throw new BadRequestException('fechaServicioFin no puede ser anterior a fechaServicioInicio');
      }
      if (dto.fechaServicioInicio) {
        data.fechaServicioInicio = fechaInicio;
        cambios.push(`Se cambió la fecha de servicio a ${fechaInicio.toISOString().slice(0, 10)}`);
      }
      if (dto.fechaServicioFin || dto.fechaServicioInicio) data.fechaServicioFin = fechaFin;
      if (dto.horaServicio !== undefined && dto.horaServicio !== reserva.horaServicio) {
        data.horaServicio = dto.horaServicio;
        cambios.push(`Se cambió la hora de servicio a ${dto.horaServicio}`);
      }
      if (dto.monedaId && dto.monedaId !== reserva.monedaId) {
        data.monedaId = dto.monedaId;
        cambios.push('Se cambió la moneda de la reserva');
      }

      const cantidadPasajeros = dto.pasajeros?.length ?? (await this.prisma.pasajero.count({ where: { reservaId: id } }));
      let precioEstablecido = 0;
      let monedaOrigenId: string | null = null;
      if (reserva.tipo === 'PLANTILLA' && reserva.plantillaItinerarioId) {
        const plantillaEncontrada = await this.prisma.plantillaItinerario.findFirst({
          where: { id: reserva.plantillaItinerarioId, agenciaId },
          include: { dias: { include: { servicios: { include: { servicio: true } } } } },
        });
        precioEstablecido =
          (plantillaEncontrada?.dias.reduce(
            (acc, dia) => acc + dia.servicios.reduce((s, item) => s + Number(item.servicio.precioBase), 0),
            0,
          ) ?? 0) * cantidadPasajeros;
        monedaOrigenId = plantillaEncontrada?.dias[0]?.servicios[0]?.servicio.monedaId ?? null;
      } else if (reserva.servicioId) {
        const servicioEncontrado = await this.prisma.servicio.findFirst({
          where: { id: reserva.servicioId, agenciaId },
        });
        precioEstablecido = Number(servicioEncontrado?.precioBase ?? 0) * cantidadPasajeros;
        monedaOrigenId = servicioEncontrado?.monedaId ?? null;
      }
      if (dto.precioLiquidado !== undefined) {
        // Igual que en create(): el precio establecido está en la moneda propia del
        // servicio/plantilla, hay que convertirlo a la moneda de la reserva antes de comparar.
        const monedaDestinoId = dto.monedaId ?? reserva.monedaId;
        const precioEstablecidoEnMonedaElegida = await this.convertirEntreMonedas(
          agenciaId,
          precioEstablecido,
          monedaOrigenId,
          monedaDestinoId,
        );
        if (dto.precioLiquidado < precioEstablecidoEnMonedaElegida) {
          throw new BadRequestException(
            `El precio a liquidar no puede ser menor al precio establecido (${precioEstablecidoEnMonedaElegida.toFixed(2)})`,
          );
        }
        data.total = dto.precioLiquidado;
        cambios.push(`Se cambió el precio liquidado a ${dto.precioLiquidado.toFixed(2)}`);
      }

      // Reservas de "servicio"/"plantilla" tienen un único día de itinerario (o varios, para
      // plantilla) que se recorren completos: si cambió la fecha de inicio, se recalculan todos
      // los días de itinerario en base al nuevo inicio, igual que en la creación.
      if (dto.fechaServicioInicio) {
        const dias = await this.prisma.itinerarioDia.findMany({
          where: { itinerario: { reservaId: id } },
          orderBy: { numeroDia: 'asc' },
        });
        for (const dia of dias) {
          await this.prisma.itinerarioDia.update({
            where: { id: dia.id },
            data: { fecha: new Date(fechaInicio.getTime() + (dia.numeroDia - 1) * MS_POR_DIA) },
          });
        }
      }
    }

    if (dto.pasajeros) {
      const hayResponsable = dto.pasajeros.some((p) => p.esResponsable);
      const pasajerosData = dto.pasajeros.map((p, i) => ({
        ...p,
        esResponsable: hayResponsable ? Boolean(p.esResponsable) : i === 0,
      }));
      await this.prisma.pasajero.deleteMany({ where: { reservaId: id } });
      data.pasajeros = { create: pasajerosData };
      cambios.push('Se actualizó la lista de pasajeros');
    }

    await this.prisma.reserva.update({ where: { id }, data });

    if (cambios.length) {
      await this.prisma.reservaHistorial.createMany({
        data: cambios.map((descripcion) => ({ reservaId: id, usuarioId, descripcion })),
      });
    }

    if (dto.fechaServicioInicio || dto.serviciosMultiples?.length) {
      // El voucher (QR) codifica la reserva y su expiración según fechaServicioFin; si esta
      // cambió hay que regenerarlo para que el QR/expiración sigan siendo correctos.
      await this.prisma.voucher.deleteMany({ where: { reservaId: id } });
      await this.vouchersService.generar(id, agenciaId, reserva.codigoReserva, fechaFin);
    }

    return this.findOne(agenciaId, id);
  }

  async cancelar(agenciaId: string, id: string, usuarioId: string) {
    await this.findOne(agenciaId, id);
    const reserva = await this.prisma.reserva.update({ where: { id }, data: { estado: 'CANCELADA' } });
    await this.prisma.reservaHistorial.create({
      data: { reservaId: id, usuarioId, descripcion: 'Se canceló la reserva' },
    });
    await this.linksPagoService.cancelarPendientesDeReserva(agenciaId, id);
    return reserva;
  }

  /**
   * Elimina una reserva de forma permanente. Solo permitido si la fecha de servicio es HOY
   * (según el día calendario del cliente, recibido en `hoy` como "YYYY-MM-DD"); para cualquier
   * otro día (pasado o futuro) solo se permite cancelar (ver `cancelar`). fechaServicioInicio se
   * guarda como medianoche UTC del día seleccionado, así que comparar su parte de fecha en UTC
   * siempre refleja el día calendario real elegido, sin importar la hora actual del servidor.
   */
  async eliminar(agenciaId: string, id: string, hoy: string) {
    const reserva = await this.prisma.reserva.findFirst({ where: { id, agenciaId } });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');

    const fechaReserva = reserva.fechaServicioInicio.toISOString().slice(0, 10);
    if (fechaReserva !== hoy) {
      throw new BadRequestException(
        'Solo se pueden eliminar reservas cuya fecha de servicio sea hoy. Para otras fechas, use Cancelar.',
      );
    }

    await this.prisma.$transaction([
      this.prisma.pago.deleteMany({ where: { reservaId: id } }),
      this.prisma.cotizacion.updateMany({ where: { reservaId: id }, data: { reservaId: null } }),
      this.prisma.reserva.delete({ where: { id } }),
    ]);
    return { success: true };
  }

  /**
   * Confirma una reserva registrando un pago (total o parcial). La forma de pago se elige en
   * este paso (no al crear la reserva). Puede llamarse más de una vez sobre la misma reserva
   * para registrar abonos sucesivos hasta cubrir el saldo pendiente (total de la reserva menos
   * lo ya abonado); cada llamada valida que el monto no supere ese saldo. Los requisitos
   * (número/referencia de pago y foto de comprobante) dependen de cómo esté configurada la
   * forma de pago elegida (FormaPago.config: { requiereReferencia, requiereComprobante,
   * permitePagoDiferido, impuestoPorcentaje }):
   * - Si permitePagoDiferido es true, se puede confirmar sin referencia ni comprobante (el
   *   cliente pagará después); el pago queda registrado con estado PENDIENTE en vez de PAGADO.
   * - Si no, se aplican requiereReferencia/requiereComprobante como antes (por defecto
   *   requiereReferencia=true, requiereComprobante=false).
   * - Si impuestoPorcentaje está configurado, se calcula un impuesto sobre el monto y se
   *   guarda aparte en Pago.montoImpuesto: es un cargo de la forma de pago, no un abono, así
   *   que no se suma al total abonado ni se descuenta del saldo pendiente de la reserva.
   * En reservas MULTIPLE no hay un total/moneda único, así que monto y monedaId son obligatorios.
   */
  async confirmar(agenciaId: string, id: string, usuarioId: string, dto: ConfirmarReservaDto) {
    const reserva = await this.prisma.reserva.findFirst({
      where: { id, agenciaId },
      include: {
        moneda: true,
        itinerario: { include: INCLUDE_ITINERARIO_MONTOS },
        pagos: { include: { moneda: true } },
      },
    });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');
    if (reserva.estado === 'CANCELADA') {
      throw new BadRequestException('No se puede confirmar una reserva cancelada');
    }

    const formaPago = await this.prisma.formaPago.findFirst({
      where: { id: dto.formaPagoId, agenciaId },
    });
    if (!formaPago) throw new NotFoundException('Forma de pago no encontrada');

    const config =
      (formaPago.config as {
        requiereReferencia?: boolean;
        requiereComprobante?: boolean;
        permitePagoDiferido?: boolean;
        impuestoPorcentaje?: number;
      }) ?? {};
    const permitePagoDiferido = config.permitePagoDiferido ?? false;
    const requiereReferencia = permitePagoDiferido ? false : (config.requiereReferencia ?? true);
    const requiereComprobante = permitePagoDiferido ? false : (config.requiereComprobante ?? false);

    if (requiereReferencia && !dto.referenciaExterna) {
      throw new BadRequestException(
        `El número de pago es obligatorio para la forma de pago "${formaPago.nombre}"`,
      );
    }
    if (requiereComprobante && !dto.comprobanteUrl) {
      throw new BadRequestException(
        `La foto del comprobante es obligatoria para la forma de pago "${formaPago.nombre}"`,
      );
    }

    // Saldo pendiente = total de la reserva (todas sus monedas) menos lo ya abonado (PAGADO).
    // Se calcula sobre el total completo de la reserva, no fraccionado por moneda: si los
    // servicios o los abonos previos están repartidos en más de una moneda, comparar solo contra
    // el saldo de la moneda de este pago en particular subestima lo que realmente falta (ver
    // saldoPendienteConvertido). Si no se indica monto, se usa por defecto ese saldo completo,
    // convertido a la moneda elegida para este pago.
    //
    // No se valida que el monto no supere el saldo pendiente: se permite cobrar de más (p. ej.
    // impuestos, propinas u otros cargos adicionales no reflejados en los servicios de la
    // reserva), así que un abono excedente es válido y no debe bloquearse.
    const montosReserva = desglosePorMoneda(reserva);
    const abonadoActual = calcularAbonado(reserva.pagos);
    const saldoActual = calcularSaldoPendiente(montosReserva, abonadoActual);

    const monedaPagoId =
      dto.monedaId ?? reserva.monedaId ?? (montosReserva.length === 1 ? montosReserva[0].monedaId : undefined);
    if (!monedaPagoId) {
      throw new BadRequestException(
        'Esta reserva incluye servicios en distintas monedas: indica el monto y la moneda de este pago',
      );
    }
    const monedaPago = await this.prisma.moneda.findFirst({ where: { id: monedaPagoId, agenciaId } });
    if (!monedaPago) throw new NotFoundException('Moneda no encontrada');

    const monedaPrincipal = await this.obtenerMonedaPrincipal(agenciaId);
    const saldoPendienteEnMonedaPago = this.saldoPendienteConvertido(saldoActual, monedaPrincipal, {
      id: monedaPago.id,
      codigo: monedaPago.codigo,
      simbolo: monedaPago.simbolo,
      tasaCambio: Number(monedaPago.tasaCambio),
    });

    const monto = dto.monto ?? saldoPendienteEnMonedaPago;
    if (monto === undefined) {
      throw new BadRequestException(
        'Esta reserva incluye servicios en distintas monedas: indica el monto y la moneda de este pago',
      );
    }
    if (monto <= 0) {
      throw new BadRequestException('El monto del pago debe ser mayor a cero');
    }

    const montoImpuesto = calcularMontoImpuesto(config.impuestoPorcentaje, monto);
    const tienePrueba = Boolean(dto.referenciaExterna || dto.comprobanteUrl);

    const primeraConfirmacion = reserva.estado !== 'CONFIRMADA';
    const descripcionHistorial = primeraConfirmacion
      ? `Se confirmó la reserva con un pago de ${monto.toFixed(2)} ${monedaPago.codigo} (${formaPago.nombre})`
      : `Se registró un abono de ${monto.toFixed(2)} ${monedaPago.codigo} (${formaPago.nombre})`;

    await this.prisma.$transaction([
      this.prisma.pago.create({
        data: {
          reservaId: id,
          formaPagoId: dto.formaPagoId,
          monto,
          montoImpuesto,
          monedaId: monedaPagoId,
          referenciaExterna: dto.referenciaExterna,
          comprobanteUrl: dto.comprobanteUrl,
          estado: permitePagoDiferido && !tienePrueba ? 'PENDIENTE' : 'PAGADO',
        },
      }),
      this.prisma.reservaHistorial.create({
        data: { reservaId: id, usuarioId, descripcion: descripcionHistorial },
      }),
      this.prisma.reserva.update({
        where: { id },
        data: { estado: 'CONFIRMADA', formaPagoId: dto.formaPagoId },
      }),
    ]);

    return this.findOne(agenciaId, id);
  }

  /**
   * Genera un enlace público (sin login) al cuadre de un cliente puntual, para que el vendedor
   * se lo comparta por WhatsApp/correo y el cliente revise su estado de cuenta y pagos
   * pendientes. El token codifica clienteId + agenciaId + los mismos filtros de estado/fecha
   * usados en pantalla, así el cliente ve exactamente lo que el vendedor tenía filtrado.
   */
  async generarEnlaceCliente(agenciaId: string, clienteId: string, filtros: FiltrosReserva = {}) {
    const cliente = await this.prisma.cliente.findFirst({ where: { id: clienteId, agenciaId } });
    if (!cliente) throw new NotFoundException('Cliente no encontrado');

    const token = firmarEnlaceCliente({
      clienteId,
      agenciaId,
      estado: filtros.estado,
      fechaInicio: filtros.fechaInicio,
      fechaFin: filtros.fechaFin,
    });
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
    // Se acorta con la misma validez que el token (30 días, ver enlace-cliente-token.util), para
    // que el link corto no quede "vivo" más tiempo del que el token de destino sigue siendo válido.
    const url = await this.linksCortosService.acortar(
      `${frontendUrl}/cuadre-cliente/${token}`,
      new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    );

    return {
      url,
      cliente: { nombre: cliente.nombre, email: cliente.email, telefono: cliente.telefono },
    };
  }

  /**
   * Cuadre público de un cliente, accedido vía el enlace generado en generarEnlaceCliente. No
   * recibe `user` (sin restricción por vendedor): el cliente debe ver todas sus reservas sin
   * importar qué vendedor de la agencia las haya registrado.
   */
  async cuadrePublico(token: string) {
    const payload = verificarEnlaceCliente(token);
    const [cliente, cuadre] = await Promise.all([
      this.prisma.cliente.findFirst({ where: { id: payload.clienteId, agenciaId: payload.agenciaId } }),
      this.cuadre(payload.agenciaId, {
        clienteId: payload.clienteId,
        estado: payload.estado,
        fechaInicio: payload.fechaInicio,
        fechaFin: payload.fechaFin,
      }),
    ]);
    if (!cliente) throw new NotFoundException('Cliente no encontrado');
    return { cliente: { nombre: cliente.nombre }, ...cuadre };
  }

  /**
   * Genera un enlace público (sin login) a una reserva puntual, para que el vendedor lo
   * comparta con el cliente (WhatsApp/correo). A diferencia del voucher/QR (pensado para el
   * check-in del día, con expiración cercana a la fecha de servicio), este enlace dura 90 días
   * y siempre refleja la versión más reciente de la reserva (el token no persiste datos, solo
   * el id), para que un cliente que ya pasó de cotización a reserva pueda seguir entrando a
   * verificar cualquier modificación posterior.
   */
  async generarEnlacePublico(agenciaId: string, id: string) {
    const reserva = await this.prisma.reserva.findFirst({
      where: { id, agenciaId },
      include: {
        pasajeros: { where: { esResponsable: true }, take: 1 },
        cotizacion: { select: { codigoCotizacion: true } },
      },
    });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');
    const responsable = reserva.pasajeros[0];
    // Título descriptivo del enlace (no afecta la redirección): nombre y teléfono del pasajero
    // responsable + código de la cotización de origen (si la hay) + código de la reserva, para
    // identificar de un vistazo a quién pertenece el enlace generado.
    const titulo = [responsable?.nombre, responsable?.telefono, reserva.cotizacion?.codigoCotizacion, reserva.codigoReserva]
      .filter(Boolean)
      .join(' ');
    const token = firmarEnlaceReserva({ reservaId: id, agenciaId });
    const frontendUrl = process.env.FRONTEND_URL ?? 'http://localhost:3001';
    // Se acorta con la misma validez que el token (90 días, ver enlace-reserva-token.util).
    const url = await this.linksCortosService.acortar(
      `${frontendUrl}/reserva-cliente/${token}`,
      new Date(Date.now() + 90 * 24 * 60 * 60 * 1000),
      titulo,
    );
    return { url, titulo };
  }

  /**
   * Vista pública de una reserva, accedida vía el enlace generado en generarEnlacePublico. Sin
   * `user` (sin restricción por vendedor): el cliente debe poder verla sin sesión. Reutiliza el
   * mismo cálculo de montos/abonos/saldo que findOne para que coincida con lo que ve el
   * vendedor en el back office.
   */
  async reservaPublica(token: string) {
    const payload = verificarEnlaceReserva(token);
    const reserva = await this.prisma.reserva.findFirst({
      where: { id: payload.reservaId, agenciaId: payload.agenciaId },
      include: {
        cliente: true,
        agencia: { select: { logoUrl: true, nombre: true } },
        pasajeros: true,
        voucher: true,
        moneda: true,
        pagos: { include: { moneda: true } },
        itinerario: {
          include: { dias: { include: { servicios: { include: { servicio: true, moneda: true } } } } },
        },
        // Fallback: si la reserva no tiene notas propias, se muestran las de la cotización de
        // origen. moneda/monedaId se incluyen para poder consolidar el total en una sola moneda
        // cuando la reserva es MULTIPLE (ver monedaReservaDe).
        cotizacion: { select: { notas: true, monedaId: true, moneda: true } },
        // Todos los links de pago vigentes (puede haber más de uno PENDIENTE a la vez, p. ej. el
        // abono mínimo y el 100% generados automáticamente al confirmar la cotización, ver
        // LinksPagoService.generarAutomaticos): se listan ordenados de menor a mayor monto para
        // que el cliente elija cuál pagar directamente desde su enlace de reserva, sin que el
        // vendedor tenga que reenviárselos aparte. urlPago/monto > 0 excluye el registro a medio
        // crear (ver LinksPagoService.generar: se crea con urlPago '' y se completa recién cuando
        // el proveedor confirma el checkout).
        linksPago: {
          where: { estado: 'PENDIENTE', urlPago: { not: '' }, monto: { gt: 0 } },
          orderBy: { monto: 'asc' },
          include: { moneda: true },
        },
      },
    });
    if (!reserva) throw new NotFoundException('Reserva no encontrada');
    const { linksPago, ...reservaSinLinksPago } = reserva;
    const montos = desglosePorMoneda(reserva);
    const monedaPrincipal = await this.obtenerMonedaPrincipal(reserva.agenciaId);
    const totalAbonado = calcularAbonado(reserva.pagos);
    const saldoPendiente = calcularSaldoPendiente(montos, totalAbonado);
    // Para el enlace público el cliente no debe ver una lista de montos en varias monedas (eso
    // es información interna de desglose): se convierte todo a la moneda que quedó asignada a la
    // reserva (Reserva.monedaId) o, si es MULTIPLE y no tiene una propia, a la moneda elegida en
    // la cotización de origen.
    const monedaReserva = monedaReservaDe(reserva);
    return {
      ...reservaSinLinksPago,
      linksPagoPendientes: linksPago.map((l) => ({
        id: l.id,
        monto: l.monto,
        moneda: { codigo: l.moneda.codigo, simbolo: l.moneda.simbolo },
        urlPago: l.urlPago,
      })),
      montos,
      totalPrincipal: convertirAPrincipal(montos, monedaPrincipal),
      totalAbonado,
      totalAbonadoPrincipal: convertirAPrincipal(totalAbonado, monedaPrincipal),
      saldoPendiente,
      saldoPendientePrincipal: convertirAPrincipal(saldoPendiente, monedaPrincipal),
      totalEnMonedaReserva: convertirAPrincipal(montos, monedaReserva),
      totalAbonadoEnMonedaReserva: convertirAPrincipal(totalAbonado, monedaReserva),
      saldoPendienteEnMonedaReserva: convertirAPrincipal(saldoPendiente, monedaReserva),
    };
  }
}
