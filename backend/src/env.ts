export type Bindings = {
  DB: D1Database;
  JWT_SECRET: string;
  APP_ENV?: 'development' | 'production';
  EMAIL_FROM?: string;
  RESEND_API_KEY?: string;
  CORS_ORIGINS?: string;
  WEB_SESSION_ORIGIN?: string;
  WEB_API_ORIGIN?: string;
  ANDROID_SHA256_CERT_FINGERPRINT?: string;
  ANDROID_DOWNLOAD_URL?: string;
  IOS_APP_STORE_URL?: string;
  IOS_TEAM_ID?: string;
  EXPO_ACCESS_TOKEN?: string;
  DELIVERY_RECEIPT_SECRET?: string;
  MESSAGE_DELETE_WINDOW_MS?: string;
  CONVERSATIONS?: DurableObjectNamespace;
};

export type WorkerBindings = Bindings & {
  CONVERSATIONS: DurableObjectNamespace;
  PUSH_DELIVERIES?: DurableObjectNamespace;
  STATUS_MEDIA: R2Bucket;
  CF_VERSION_METADATA?: WorkerVersionMetadata;
};

export type AuthVariables = {
  authUserId: string;
  authTokenVersion: number;
  authRole: 'user' | 'admin';
  requestId?: string;
};
