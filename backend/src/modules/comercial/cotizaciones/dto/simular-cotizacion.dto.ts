import { Type } from 'class-transformer';
import { ArrayMinSize, IsArray, IsDateString, IsInt, IsOptional, IsString, Min, ValidateNested } from 'class-validator';
import { CotizacionItemDto } from './create-cotizacion.dto';

/**
 * Endpoint de solo lectura (gap "simulación de precio" de docs/ai-integration/AI_INTEGRATION_PLAN.md
 * §3, `get_service_price`): calcula el precio de una posible cotización sin crear ningún
 * registro, reutilizando exactamente la misma lógica de precios que CreateCotizacionDto
 * (CotizacionesService.construirItems/resolverListaPrecio/resolverMoneda). No incluye los
 * campos propios del cliente/responsable porque nunca se persiste nada.
 */
export class SimularCotizacionDto {
  @IsInt()
  @Min(1)
  cantidadPersonas: number;

  @IsDateString()
  fechaServicio: string;

  @IsOptional()
  @IsString()
  listaPrecioId?: string;

  @IsOptional()
  @IsString()
  monedaId?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @Type(() => CotizacionItemDto)
  items: CotizacionItemDto[];
}
