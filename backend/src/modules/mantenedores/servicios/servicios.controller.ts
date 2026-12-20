import { Body, Controller, Get, Param, Post, Put, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CurrentUser, AuthenticatedUser } from '../../../common/decorators/current-user.decorator';
import { assertPermiso } from '../../../common/utils/permisos.util';
import { ServiciosService } from './servicios.service';
import { CreateServicioDto } from './dto/create-servicio.dto';
import { FiltrosServicioDto } from './dto/filtros-servicio.dto';

@Controller('servicios')
@UseGuards(JwtAuthGuard)
export class ServiciosController {
  constructor(private readonly serviciosService: ServiciosService) {}

  @Get()
  findAll(@CurrentUser() user: AuthenticatedUser, @Query() filtros: FiltrosServicioDto) {
    return this.serviciosService.findAll(user.agenciaId, filtros.skip, filtros.limit, user.rol, filtros.q);
  }

  @Get(':id')
  findOne(@CurrentUser() user: AuthenticatedUser, @Param('id') id: string) {
    return this.serviciosService.findOne(user.agenciaId, id, user.rol);
  }

  @Post()
  create(@CurrentUser() user: AuthenticatedUser, @Body() dto: CreateServicioDto) {
    assertPermiso(user, 'servicios', 'escribir');
    return this.serviciosService.create(user.agenciaId, dto);
  }

  @Put(':id')
  update(
    @CurrentUser() user: AuthenticatedUser,
    @Param('id') id: string,
    @Body() dto: Partial<CreateServicioDto>,
  ) {
    assertPermiso(user, 'servicios', 'escribir');
    return this.serviciosService.update(user.agenciaId, id, dto);
  }
}
