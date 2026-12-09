# Clavier de discussion

## Positionnement

Le layout racine monte une seule fois `KeyboardProvider` autour de `SafeAreaProvider`. Sur iOS et Android, `KeyboardStickyView` enveloppe le pied du chat (réponse, enregistrement et barre de composition) et suit le clavier. Son offset fermé tient compte de l’inset inférieur; l’offset ouvert est nul. La hauteur réelle du pied est mesurée uniquement pour réserver la même place dans la liste inversée.

Android conserve `edgeToEdgeEnabled: true` et `softwareKeyboardLayoutMode: "resize"` dans `app.json`. `KeyboardStickyView` de `react-native-keyboard-controller@1.21.9` utilise lui-même `adjustResize`; aucun `KeyboardAvoidingView`, listener clavier, calcul de hauteur du clavier ou correction manuelle ne doit être ajouté au chat en parallèle.

Sur Web, le pied utilise une `View` simple; la racine reste sous `KeyboardProvider`, mais le mouvement sticky natif n’est pas appliqué.

## Expo Go et development build

`npx expo install react-native-keyboard-controller` sélectionne la version compatible SDK 57 (`1.21.9`), déjà déclarée dans `package.json`. La fiche Expo SDK 57 indique que le module est inclus dans Expo Go, tandis que le guide clavier générique d’Expo indique qu’un development build est nécessaire. Pour valider le natif de façon déterministe, utiliser le profil development déjà défini :

```powershell
npm run build:development:android
npm run build:development:ios
```

Pour tester sur un iPhone sans abonnement Apple Developer payant, Expo Go peut être utilisé si la version disponible sur l’App Store correspond au SDK 57 et inclut le module. Sinon, un Mac avec Xcode et un Apple ID gratuit (Personal Team) permet de lancer une development build locale sur un appareil personnel; la signature personnelle expire généralement après sept jours. Cette machine Windows ne peut pas produire la build iOS locale.

Sur ce Mac, la commande locale est `npx expo run:ios --device`; sélectionner ensuite l’équipe Personal Team dans Xcode.

## Vérification appareil

Tester la fermeture et l’ouverture du clavier, la barre toujours visible, le champ sur une à cinq lignes, l’envoi, les pièces jointes, le panneau emoji, la rotation portrait/paysage et l’absence de saut visuel.

Sur le Samsung Galaxy A07, vérifier avec Samsung Keyboard et Gboard, puis avec la navigation à trois boutons et par gestes. La barre doit rester au-dessus du clavier et de la barre système, sans double déplacement. Ces comportements natifs doivent être confirmés sur appareils réels; le typecheck ou le rendu Web ne valident pas les animations système.
