import { AnyPack, TargetKind } from '../types';
import { albPack } from './alb';
import { ecsServicePack } from './ecs-service';
import { logsPack } from './logs';
import { rdsInstancePack } from './rds-instance';

/**
 * Catalogo de packs. Cada carpeta de `src/packs/<id>/` DEBE estar aqui y cada entrada DEBE tener su carpeta (G18: el gate descubre las carpetas por
 * disco y compara). Un pack nuevo entra por el ciclo de cosecha: una carpeta con `index.ts`, `README.md` y su golden.
 */
export const PACKS: readonly AnyPack[] = [ecsServicePack, albPack, rdsInstancePack, logsPack];

export function packFor(kind: TargetKind): AnyPack {
  const pack = PACKS.find((p) => p.appliesTo === kind);
  if (!pack) throw new Error(`No hay un pack para el tipo de target ${JSON.stringify(kind)}`);
  return pack;
}
