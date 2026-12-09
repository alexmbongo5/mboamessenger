# Récupération du mot de passe

Le parcours accepte le nom d’utilisateur ou l’adresse e-mail du compte. L’adresse doit être enregistrée et vérifiée. `POST /auth/forgot-password` renvoie toujours une réponse neutre (`202`, `{"data":{"accepted":true}}`) pour empêcher l’énumération des comptes. L’application ne peut donc pas confirmer qu’un compte précis n’a pas d’adresse ; elle indique qu’une adresse vérifiée est nécessaire et invite à vérifier l’adresse associée si aucun code n’arrive.

Les codes à 6 chiffres sont générés avec `crypto.getRandomValues`, hachés avec SHA-256 et un sel aléatoire, et expirent au bout de 10 minutes. Après vérification, un jeton de réinitialisation aléatoire valable 10 minutes est retourné une seule fois ; seule son empreinte est conservée. Le code est consommé dès sa vérification, le jeton à la modification du mot de passe, et les tentatives sont limitées à cinq. Les trois routes sont limitées par adresse IP et identifiant/compte.

La réinitialisation emploie le hachage PBKDF2-SHA-256 existant. Elle incrémente `users.token_version`, invalide les autres jetons JWT et tickets WebSocket, et ferme les WebSockets en arrière-plan.

## Migration D1

La migration `0029_secure_password_resets.sql` ajoute les champs de sel, d’expiration, de tentatives et d’usage ainsi que l’empreinte du jeton. Elle est additive pour préserver la migration `0028_email_recovery.sql` déjà présente dans les environnements déployés.

Depuis la racine du dépôt, appliquer d’abord la migration localement :

```powershell
npm run db:migrate:local
```

Ou depuis `backend/` :

```powershell
npx wrangler d1 migrations apply mboa-messenger-db --local
```

Après vérification locale, appliquer explicitement la migration sur la base de production :

```powershell
Set-Location .\backend
npx wrangler d1 migrations apply mboa-messenger-db --remote
npx wrangler d1 migrations list mboa-messenger-db --remote
```

La base distante est celle liée sous `[[d1_databases]]` dans `wrangler.toml`. Vérifier que la migration `0029_secure_password_resets.sql` apparaît dans la liste avant de déployer le Worker.

## Configuration et Resend

Variables et secrets :

- `RESEND_API_KEY` — secret Wrangler, jamais une variable publique ni une valeur codée en dur.
- `EMAIL_FROM` — expéditeur d’un domaine vérifié Resend ; déjà configuré dans `[vars]` de `wrangler.toml` comme `mboa <no-reply@mboamessenger.com>`.
- `JWT_SECRET` — secret Wrangler existant, requis pour l’authentification.
- `APP_ENV` — `production` en production ; en `development`, le code peut être écrit dans les journaux locaux si Resend n’est pas configuré.

Pour les tests locaux sans envoi d’e-mail, créer `backend/.dev.vars` avec `APP_ENV=development` et un `JWT_SECRET` local d’au moins 32 caractères. Le Worker affiche alors le code uniquement dans les journaux de développement. Pour tester une livraison locale, ajouter `RESEND_API_KEY` et un `EMAIL_FROM` autorisé par le domaine Resend ; ne jamais committer ou partager `.dev.vars`.

Avant le déploiement :

1. Vérifier le domaine d’expédition dans Resend et publier ses enregistrements SPF/DKIM dans Cloudflare. Configurer DMARC.
2. Vérifier que `EMAIL_FROM` utilise bien ce domaine.
3. Depuis `backend/`, saisir la clé API dans l’invite Wrangler (ne pas la placer dans la commande) :

```powershell
npx wrangler secret put RESEND_API_KEY
npx wrangler deploy --config .\wrangler.toml
```

Le Worker utilise l’API Resend `https://api.resend.com/emails`. L’e-mail français a pour objet **« Votre code de réinitialisation mboa Messenger »**, contient le code en HTML et en texte brut, rappelle la validité de 10 minutes et demande d’ignorer le message si le destinataire n’a pas demandé la récupération. Le contenu est localisé selon la langue du compte.

## Vérification de bout en bout

### Local

1. Appliquer les migrations locales puis démarrer le Worker :

```powershell
npm run db:migrate:local
npm run dev:backend
```

2. Créer un compte de test, ajouter un e-mail dans le profil et le vérifier. Pour obtenir le code sans configurer Resend, lancer Wrangler avec `APP_ENV=development` sans `RESEND_API_KEY`, puis le lire dans les journaux locaux.
3. Tester le parcours HTTP (remplacer les exemples et ne pas utiliser de vrais mots de passe dans l’historique du terminal) :

```powershell
$base = 'http://localhost:8787'
curl.exe -i -X POST "$base/auth/forgot-password" -H "Content-Type: application/json" -H "CF-Connecting-IP: 203.0.113.11" --data-raw '{"identifier":"amina_test"}'
curl.exe -i -X POST "$base/auth/verify-reset-code" -H "Content-Type: application/json" -H "CF-Connecting-IP: 203.0.113.11" --data-raw '{"identifier":"amina_test","code":"123456"}'
curl.exe -i -X POST "$base/auth/reset-password" -H "Content-Type: application/json" -H "CF-Connecting-IP: 203.0.113.11" --data-raw '{"resetToken":"RESET_TOKEN_RENVOYE","newPassword":"A new password 8"}'
```

La deuxième réponse contient `data.resetToken`. Tester un code incorrect, cinq erreurs, le code expiré, le jeton expiré/réutilisé, le renvoi bloqué pendant 60 secondes et la limite de cinq demandes par heure. Confirmer que l’ancien mot de passe et les anciens JWT ne fonctionnent plus, puis se connecter avec le nouveau mot de passe.

### Production et Web

Après migration distante, déployer le Worker avec le secret Resend configuré. Pour le parcours en production, utiliser uniquement un compte de test que vous contrôlez : l’envoi peut envoyer un vrai e-mail.

Le Web n’accède pas directement à D1 : il envoie ses requêtes à l’API configurée par `EXPO_PUBLIC_API_URL`. Le script de production `mobile/scripts/build-web-production.mjs` force et vérifie `https://api.mboamessenger.com` dans le bundle :

```powershell
Set-Location .\mobile
npm run build:web:prod
```

Dans les outils réseau du navigateur sur `https://mboamessenger.com`, vérifier que les trois requêtes `/auth/...` ciblent `https://api.mboamessenger.com`, et non `localhost`, un Worker de prévisualisation ou une URL de développement. Ce domaine est lié au Worker de production ; son `wrangler.toml` lie `DB` à la base D1 distante configurée dans `[[d1_databases]]`. Vérifier aussi la migration `0029` avec `wrangler d1 migrations list ... --remote` avant de tester. Ne jamais utiliser un compte ou une adresse qui ne vous appartient pas pour les essais de production.

## Erreurs et tests automatisés

Les réponses distinguent `RESET_CODE_INVALID`, `RESET_CODE_EXPIRED`, `RESET_CODE_TOO_MANY_ATTEMPTS`, `RESET_RATE_LIMITED`, `RESET_TOKEN_INVALID` et `RESET_TOKEN_EXPIRED`. La demande initiale reste volontairement neutre, même pour un compte inconnu ou sans adresse vérifiée.

```powershell
npm --prefix .\backend test -- test\auth.test.ts test\auth-recovery.test.ts test\username-login.test.ts
npm --prefix .\mobile run i18n:check
npm --prefix .\mobile run typecheck
```
