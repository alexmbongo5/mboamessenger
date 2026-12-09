export const palette = {
  forest: '#1B5E3B',
  forestDark: '#0F3D26',
  forestLight: '#E3F1E8',
  forestBright: '#3FA56B',
  ochre: '#C98B2B',
  gold: '#E3B23C',
  red: '#C8372D',
  lightBackground: '#F7F8F4',
  darkBackground: '#0C1A12',
  white: '#FFFFFF',
  ink: '#17231B',
  muted: '#5B675F',
  border: '#DCE3DC',
  receivedBubble: '#FFFFFF',
  darkSurface: '#14251A',
  darkRaised: '#1B3022',
  darkInk: '#F1F5F1',
  darkMuted: '#B8C7BC',
  darkBorder: '#314638',
} as const;

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  xxl: 32,
} as const;

export const radii = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  pill: 999,
} as const;

export const typography = {
  title: 22,
  titleLineHeight: 28,
  body: 16,
  secondary: 13,
  caption: 11,
} as const;

export const iconSizes = {
  small: 16,
  medium: 20,
  standard: 24,
  large: 28,
} as const;

export const animation = {
  fast: 150,
  normal: 200,
  slow: 250,
} as const;

export const shadows = {
  card: {
    shadowColor: '#0C1A12',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.08,
    shadowRadius: 8,
    elevation: 2,
  },
} as const;

export type ThemeColors = {
  background: string;
  surface: string;
  raised: string;
  text: string;
  secondaryText: string;
  mutedText: string;
  primary: string;
  primaryPressed: string;
  primarySoft: string;
  accent: string;
  accentSoft: string;
  danger: string;
  border: string;
  receivedBubble: string;
  sentBubble: string;
  onPrimary: string;
  onAccent: string;
  onDanger: string;
};

export const lightColors: ThemeColors = {
  background: palette.lightBackground,
  surface: palette.white,
  raised: '#EEF2EC',
  text: palette.ink,
  secondaryText: palette.forestDark,
  mutedText: palette.muted,
  primary: palette.forest,
  primaryPressed: palette.forestDark,
  primarySoft: palette.forestLight,
  accent: palette.ochre,
  accentSoft: '#FFF2D8',
  danger: palette.red,
  border: palette.border,
  receivedBubble: palette.white,
  sentBubble: palette.forestLight,
  onPrimary: palette.white,
  onAccent: palette.darkBackground,
  onDanger: palette.white,
};

export const darkColors: ThemeColors = {
  background: palette.darkBackground,
  surface: palette.darkSurface,
  raised: palette.darkRaised,
  text: palette.darkInk,
  secondaryText: palette.forestBright,
  mutedText: palette.darkMuted,
  primary: palette.forestBright,
  primaryPressed: '#62BD83',
  primarySoft: '#1D3A28',
  accent: palette.gold,
  accentSoft: '#45371A',
  danger: '#FF796F',
  border: palette.darkBorder,
  receivedBubble: palette.darkSurface,
  sentBubble: '#1D3A28',
  onPrimary: palette.darkBackground,
  onAccent: palette.darkBackground,
  onDanger: palette.darkBackground,
};

export type ThemeMode = 'light' | 'dark' | 'system';
