import type { Bindings } from '../env';

type OriginEnvironment = Pick<Bindings, 'APP_ENV' | 'CORS_ORIGINS'> | undefined;

const developmentOrigins = ['http://localhost:8081', 'http://127.0.0.1:8081'];

export function getAllowedOrigins(env: OriginEnvironment): string[] {
  const configured = env?.CORS_ORIGINS
    ?.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
  if (configured?.length) return configured;
  return env?.APP_ENV === 'development' ? developmentOrigins : [];
}

export function isAllowedBrowserOrigin(
  origin: string | null,
  env: OriginEnvironment,
): boolean {
  return origin === null || getAllowedOrigins(env).includes(origin);
}
