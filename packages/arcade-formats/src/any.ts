import { FIGHTER_SCHEMA, validateFighter } from './fighter.js';
import type { ArcadeFighter } from './fighter.js';
import { SHEET_SCHEMA, validateSheet } from './sheet.js';
import type { ArcadeSheet } from './sheet.js';
import { STAGE_SCHEMA, validateStage } from './stage.js';
import type { ArcadeStage } from './stage.js';
import { TILESET_SCHEMA, validateTileset } from './tileset.js';
import type { ArcadeTileset } from './tileset.js';

/** Validates any file of this package by its `schema`. For tests that walk an asset tree. */
export function validateArcadeFile(
  v: unknown,
): ArcadeFighter | ArcadeSheet | ArcadeStage | ArcadeTileset {
  const schema = (v as { schema?: unknown } | null)?.schema;
  if (schema === SHEET_SCHEMA) return validateSheet(v);
  if (schema === FIGHTER_SCHEMA) return validateFighter(v);
  if (schema === STAGE_SCHEMA) return validateStage(v);
  if (schema === TILESET_SCHEMA) return validateTileset(v);
  throw new Error(`unknown schema ${JSON.stringify(schema)}`);
}
