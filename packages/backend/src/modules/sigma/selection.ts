/** What a synchronization from SigmaHQ may be asked for. */
import { z } from 'zod';

export const MAX_SELECTED_CATEGORIES = 200;
export const MAX_SELECTED_RULES = 5000;

// Folders and files of the catalog: letters, digits, ".", "_" and "-", between slashes.
const isCatalogPath = (path: string) =>
  path.split('/').every((s) => /^[A-Za-z0-9._-]+$/.test(s) && s !== '.' && s !== '..');

export const categoryPathSchema = z.string().max(200).refine(isCatalogPath, 'Not a category of the catalog');

const rulePathSchema = z
  .string()
  .max(512)
  .refine((path) => isCatalogPath(path) && /\.ya?ml$/i.test(path), 'Not a rule of the catalog');

export const syncSelectionSchema = z.object({
  categories: z
    .array(categoryPathSchema)
    .max(MAX_SELECTED_CATEGORIES, `At most ${MAX_SELECTED_CATEGORIES} categories`)
    .optional()
    .default([]),
  rules: z
    .array(rulePathSchema)
    .max(MAX_SELECTED_RULES, `At most ${MAX_SELECTED_RULES} rules`)
    .optional()
    .default([]),
});
