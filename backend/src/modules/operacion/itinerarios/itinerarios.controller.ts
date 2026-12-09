import { Controller, Get, Param, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { ItinerariosService } from './itinerarios.service';

@Controller('itinerarios')
@UseGuards(JwtAuthGuard)
export class ItinerariosController {
  constructor(private readonly itinerariosService: ItinerariosService) {}

  @Get()
  findPorRangoFecha(
    @CurrentUser() user: AuthenticatedUser,
    @Query('fechaDesde') fechaDesde: string,
    @Query('fechaHasta') fechaHasta: string,
    @Query('usuarioIds') usuarioIds?: string,
    @Query('servicio') servicio?: string,
  ) {
    const vendedorIds = usuarioIds ? usuarioIds.split(',').filter(Boolean) : undefined;
    const hoy = new Date().toISOString();
    return this.itinerariosService.findPorRangoFecha(
      user.agenciaId,
      fechaDesde ?? hoy,
      fechaHasta ?? fechaDesde ?? hoy,
      vendedorIds,
      servicio,
    );
  }

  @Get('reserva/:reservaId')
  findByReserva(@CurrentUser() user: AuthenticatedUser, @Param('reservaId') reservaId: string) {
    return this.itinerariosService.findByReserva(user.agenciaId, reservaId);
  }
}
