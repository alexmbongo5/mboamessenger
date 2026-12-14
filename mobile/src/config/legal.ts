export const LEGAL_URLS = {
  terms: 'https://mboamessenger.com/conditions',
  privacy: 'https://mboamessenger.com/confidentialite',
} as const;

export const TERMS_VERSION = '1.2';

export type LegalAcceptance = {
  termsVersion: string;
  termsAcceptedAt: string;
};
