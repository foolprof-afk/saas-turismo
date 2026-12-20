import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Min } from 'class-validator';

/**
 * Filtros de búsqueda de servicios (usados en GET /servicios) más paginación, mismo patrón que
 * FiltrosCotizacionDto. `q` habilita `search_services` (gap G1 de docs/ai-integration): búsqueda
 * libre por nombre, descripción o palabras clave (ver ServiciosService.whereCatalogo).
 */
export class FiltrosServicioDto {
  @IsOptional()
  @IsString()
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page: number = 1;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  limit: number = 20;

  get skip(): number {
    return (this.page - 1) * this.limit;
  }
}
