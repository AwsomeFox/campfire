import { createZodDto } from 'nestjs-zod';
import { CastSessionCreate, CastSessionExit, PlayerDisplaySceneSet } from '@campfire/schema';

export class CastSessionCreateDto extends createZodDto(CastSessionCreate.strict()) {}
export class PlayerDisplaySceneSetDto extends createZodDto(PlayerDisplaySceneSet.strict()) {}
export class CastSessionExitDto extends createZodDto(CastSessionExit.strict()) {}
