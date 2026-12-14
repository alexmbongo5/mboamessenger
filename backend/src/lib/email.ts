import type { SupportedLanguage } from './languages';

type EmailBindings = {
  APP_ENV?: 'development' | 'production';
  EMAIL_FROM?: string;
  RESEND_API_KEY?: string;
};

type EmailMessage =
  | { kind: 'verification'; to: string; code: string; language: SupportedLanguage }
  | { kind: 'password-reset'; to: string; code: string; language: SupportedLanguage }
  | { kind: 'password-changed'; to: string; changedAt: Date; language: SupportedLanguage }
  | { kind: 'email-changed'; to: string; language: SupportedLanguage }
  | {
      kind: 'report';
      to: string;
      reportId: string;
      reporterUsername: string;
      targetUsername: string;
      reason: string;
      createdAt: string;
      commentSummary: string;
      actionUrl: string;
      language: SupportedLanguage;
    };

type EmailContent = {
  subject: string;
  heading: string;
  paragraphs: string[];
  code?: string;
  actionUrl?: string;
};

const RESEND_URL = 'https://api.resend.com/emails';
const FOREST_GREEN = '#174D3A';
const MAX_SEND_ATTEMPTS = 2;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatChangedAt(date: Date, language: SupportedLanguage): string {
  const locale = language === 'fr' ? 'fr-FR' : 'en-GB';
  return `${new Intl.DateTimeFormat(locale, {
    dateStyle: 'medium',
    timeStyle: 'short',
    timeZone: 'UTC',
  }).format(date)} UTC`;
}

function createContent(message: EmailMessage): EmailContent {
  if (message.kind === 'report') {
    const reportNumber = message.reportId.slice(0, 8).toUpperCase();
    return {
      subject: `Nouveau signalement ${reportNumber} · Mboa Messenger`,
      heading: 'Nouveau signalement',
      paragraphs: [
        `Signalement : ${reportNumber}`,
        `Motif : ${message.reason}`,
        `Signalant : @${message.reporterUsername}`,
        `Compte signalé : @${message.targetUsername}`,
        `Date (UTC) : ${message.createdAt}`,
        `Résumé du commentaire : ${message.commentSummary || 'Aucun commentaire'}`,
      ],
      actionUrl: message.actionUrl,
    };
  }

  if (message.kind === 'verification') {
    return message.language === 'fr'
      ? {
          subject: 'Vérifie ton adresse e-mail',
          heading: 'Vérifie ton adresse e-mail',
          paragraphs: [
            'Saisis ce code dans mboa pour confirmer ton adresse. Il est valable 10 minutes.',
            'Si tu n’es pas à l’origine de cette demande, ignore ce message.',
          ],
          code: message.code,
        }
      : {
          subject: 'Verify your email address',
          heading: 'Verify your email address',
          paragraphs: [
            'Enter this code in mboa to confirm your address. It is valid for 10 minutes.',
            'If you did not request this, you can ignore this message.',
          ],
          code: message.code,
        };
  }

  if (message.kind === 'password-reset') {
    return message.language === 'fr'
      ? {
          subject: 'Votre code de réinitialisation mboa Messenger',
          heading: 'Réinitialise ton mot de passe',
          paragraphs: [
            'Saisis ce code dans mboa pour choisir un nouveau mot de passe. Il est valable 10 minutes.',
            'Si vous n’êtes pas à l’origine de cette demande, ignorez ce message.',
          ],
          code: message.code,
        }
      : {
          subject: 'Your mboa password reset code',
          heading: 'Reset your password',
          paragraphs: [
            'Enter this code in mboa to choose a new password. It is valid for 10 minutes.',
            'If you did not request this, you can ignore this message.',
          ],
          code: message.code,
        };
  }

  if (message.kind === 'password-changed') {
    const changedAt = formatChangedAt(message.changedAt, message.language);
    return message.language === 'fr'
      ? {
          subject: 'Ton mot de passe mboa a été modifié',
          heading: 'Mot de passe modifié',
          paragraphs: [
            `La modification a été effectuée le ${changedAt}.`,
            'Si ce n’est pas toi, contacte-nous immédiatement.',
          ],
        }
      : {
          subject: 'Your mboa password was changed',
          heading: 'Password changed',
          paragraphs: [
            `The change was made on ${changedAt}.`,
            'If this was not you, contact us immediately.',
          ],
        };
  }

  return message.language === 'fr'
    ? {
        subject: 'Ton adresse e-mail mboa a été modifiée',
        heading: 'Adresse e-mail modifiée',
        paragraphs: [
          'L’adresse e-mail de récupération de ton compte mboa vient d’être modifiée.',
          'Si ce n’est pas toi, contacte-nous immédiatement.',
        ],
      }
    : {
        subject: 'Your mboa email address was changed',
        heading: 'Email address changed',
        paragraphs: [
          'The recovery email address on your mboa account was just changed.',
          'If this was not you, contact us immediately.',
        ],
      };
}

function renderHtml(content: EmailContent, language: SupportedLanguage): string {
  const code = content.code
    ? `<div style="margin:28px 0;padding:18px;border-radius:12px;background:#F0F6F2;color:${FOREST_GREEN};font-size:36px;font-weight:700;letter-spacing:10px;text-align:center">${escapeHtml(content.code)}</div>`
    : '';
  const paragraphs = content.paragraphs
    .map((paragraph) => `<p style="margin:16px 0;color:#43534B;line-height:1.6">${escapeHtml(paragraph)}</p>`)
    .join('');
  const action = content.actionUrl
    ? `<p><a href="${escapeHtml(content.actionUrl)}" style="color:${FOREST_GREEN};font-weight:700">Consulter le signalement</a></p>`
    : '';
  return `<!doctype html><html lang="${language}"><body style="margin:0;padding:24px;background:#F5F7F5;font-family:Arial,sans-serif"><main style="max-width:520px;margin:0 auto;padding:32px;border-top:4px solid #D6A84F;border-radius:16px;background:#FFFFFF"><div style="margin-bottom:20px;color:${FOREST_GREEN};font-size:20px;font-weight:700">mboa Messenger</div><h1 style="margin:0;color:${FOREST_GREEN};font-size:24px">${escapeHtml(content.heading)}</h1>${code}<div style="height:3px;background:#D6A84F"></div>${paragraphs}${action}</main></body></html>`;
}

function renderText(content: EmailContent): string {
  return [
    content.heading,
    '',
    ...(content.code ? [content.code, ''] : []),
    ...content.paragraphs,
    ...(content.actionUrl ? ['', `Consulter le signalement : ${content.actionUrl}`] : []),
    '',
    'mboa',
  ].join('\n');
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status >= 500;
}

async function deliverEmail(env: EmailBindings, message: EmailMessage): Promise<boolean> {
  const content = createContent(message);
  if (!env.RESEND_API_KEY) {
    if (env.APP_ENV === 'development' && message.kind !== 'report') {
      if (message.kind === 'verification' || message.kind === 'password-reset') {
        console.info('Authentication email code (development only)', {
          kind: message.kind,
          code: message.code,
        });
      } else {
        console.info('Authentication email skipped (development only)', { kind: message.kind });
      }
      return true;
    }
    console.error('Email delivery is not configured.', { kind: message.kind });
    return false;
  }

  if (!env.EMAIL_FROM) {
    console.error('Email sender is not configured.', { kind: message.kind });
    return false;
  }

  for (let attempt = 1; attempt <= MAX_SEND_ATTEMPTS; attempt += 1) {
    try {
      const response = await fetch(RESEND_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          'Content-Type': 'application/json',
          ...(message.kind === 'report' ? { 'Idempotency-Key': `report-${message.reportId}` } : {}),
        },
        body: JSON.stringify({
          from: env.EMAIL_FROM,
          to: [message.to],
          subject: content.subject,
          html: renderHtml(content, message.language),
          text: renderText(content),
        }),
      });
      if (response.ok) return true;
      if (!isRetryableStatus(response.status) || attempt === MAX_SEND_ATTEMPTS) {
        console.error('Email delivery failed.', {
          kind: message.kind,
          status: response.status,
          attempts: attempt,
        });
        return false;
      }
    } catch {
      if (attempt === MAX_SEND_ATTEMPTS) {
        console.error('Email delivery failed after a network error.', {
          kind: message.kind,
          attempts: attempt,
        });
        return false;
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return false;
}

export function queueEmail(
  executionContext: Pick<ExecutionContext, 'waitUntil'>,
  env: EmailBindings,
  message: EmailMessage,
): void {
  executionContext.waitUntil(deliverEmail(env, message));
}

export function deliverReportEmail(
  env: EmailBindings,
  message: Extract<EmailMessage, { kind: 'report' }>,
): Promise<boolean> {
  return deliverEmail(env, message);
}
