import { z } from 'zod';

export const supportedLanguages = ['fr', 'en'] as const;
export const languageSchema = z.enum(supportedLanguages);
export type SupportedLanguage = (typeof supportedLanguages)[number];
