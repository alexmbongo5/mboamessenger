import * as Haptics from 'expo-haptics';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
} from 'react-native';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { getLocalPreference, setLocalPreference } from '../data/localDatabase';
import {
  applySkinTone,
  emojiCategories,
  emojiData,
  getEmojiEntry,
  skinTones,
  type EmojiCategoryId,
  type EmojiEntry,
} from './emojiData';

type EmojiHistory = {
  recent: string[];
  counts: Record<string, number>;
};

type EmojiPickerProps = {
  height: number;
  keyboardOpen: boolean;
  onSelect: (emoji: string) => void;
  onBackspace: () => void;
  onLayout?: (event: LayoutChangeEvent) => void;
  onSearchFocus?: () => void;
  onSearchBlur?: () => void;
};

const historyKey = 'emojiHistory';
const emptyHistory: EmojiHistory = { recent: [], counts: {} };

function isEmojiHistory(value: unknown): value is EmojiHistory {
  return (
    typeof value === 'object' &&
    value !== null &&
    'recent' in value &&
    Array.isArray(value.recent) &&
    value.recent.every((emoji) => typeof emoji === 'string') &&
    'counts' in value &&
    typeof value.counts === 'object' &&
    value.counts !== null
    && Object.values(value.counts).every(
      (count) => typeof count === 'number' && Number.isFinite(count) && count >= 0,
    )
  );
}

function recordEmoji(history: EmojiHistory, emoji: string): EmojiHistory {
  const counts = { ...history.counts, [emoji]: (history.counts[emoji] ?? 0) + 1 };
  return {
    counts,
    recent: [emoji, ...history.recent.filter((item) => item !== emoji)].slice(0, 64),
  };
}

export function EmojiPanel({
  height,
  keyboardOpen,
  onSelect,
  onBackspace,
  onLayout,
  onSearchFocus,
  onSearchBlur,
}: EmojiPickerProps) {
  const { colors } = useTheme();
  const { width } = useWindowDimensions();
  const [category, setCategory] = useState<EmojiCategoryId>('recent');
  const [query, setQuery] = useState('');
  const [history, setHistory] = useState<EmojiHistory>(emptyHistory);
  const [toneEntry, setToneEntry] = useState<EmojiEntry>();
  const [searchFocused, setSearchFocused] = useState(false);
  const longPressedEmoji = useRef<string | undefined>(undefined);
  const compactSearch = keyboardOpen && searchFocused;

  useEffect(() => {
    let active = true;
    void getLocalPreference(historyKey).then((value) => {
      if (active && isEmojiHistory(value)) setHistory(value);
    }).catch((error: unknown) => {
      console.error('Impossible de charger les emojis récents.', error);
    });
    return () => { active = false; };
  }, []);

  const entries = useMemo(() => {
    const normalizedQuery = query.trim().toLocaleLowerCase('fr');
    if (normalizedQuery) {
      return Object.values(emojiData)
        .flat()
        .filter((entry) => entry.label.toLocaleLowerCase('fr').includes(normalizedQuery)
          || entry.emoji.includes(normalizedQuery))
        .filter((entry, index, all) => all.findIndex((item) => item.emoji === entry.emoji) === index);
    }
    if (category === 'recent') {
      const frequent = Object.entries(history.counts)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 24)
        .map(([emoji]) => emoji);
      const ordered = [...history.recent.slice(0, 24), ...frequent]
        .filter((emoji, index, all) => all.indexOf(emoji) === index)
        .slice(0, 48);
      return ordered.map((emoji) => getEmojiEntry(emoji) ?? { emoji, label: 'emoji récent' });
    }
    return emojiData[category];
  }, [category, history, query]);
  const columns = Math.max(4, Math.min(9, Math.floor((width - spacing.md) / 44)));

  const selectEmoji = (emoji: string) => {
    const next = recordEmoji(history, emoji);
    setHistory(next);
    void setLocalPreference(historyKey, next).catch((error: unknown) => {
      console.error('Impossible de conserver les emojis récents.', error);
    });
    void Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch((error: unknown) => {
      console.warn('Retour haptique indisponible.', error);
    });
    onSelect(emoji);
    setToneEntry(undefined);
  };

  return (
    <View
      onLayout={onLayout}
      accessibilityLabel="Panneau des emojis"
      style={{
        height: compactSearch ? 60 : height,
        minHeight: Math.min(compactSearch ? 60 : 180, height),
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface,
        overflow: 'hidden',
      }}
    >
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.sm, paddingHorizontal: spacing.md, paddingTop: spacing.sm }}>
        <TextInput
          accessibilityLabel="Rechercher un emoji"
          value={query}
          onFocus={() => {
            setSearchFocused(true);
            onSearchFocus?.();
          }}
          onBlur={() => {
            setSearchFocused(false);
            onSearchBlur?.();
          }}
          onChangeText={(value) => {
            setQuery(value);
            setToneEntry(undefined);
          }}
          placeholder="Rechercher"
          placeholderTextColor={colors.mutedText}
          returnKeyType="search"
          style={{
            flex: 1,
            minHeight: 44,
            paddingHorizontal: spacing.md,
            borderRadius: radii.pill,
            backgroundColor: colors.raised,
            color: colors.text,
            fontSize: Math.max(16, typography.secondary),
          }}
        />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Supprimer le caractère précédent"
          onPress={onBackspace}
          style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill }}
        >
          <Text style={{ color: colors.text, fontSize: 21 }}>⌫</Text>
        </Pressable>
      </View>
      {!compactSearch && !query.trim() ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={{ alignItems: 'center', gap: spacing.xs, paddingHorizontal: spacing.md, paddingVertical: spacing.xs }}
        >
          {emojiCategories.map((item) => {
            const selected = category === item.id;
            return (
              <Pressable
                key={item.id}
                accessibilityRole="button"
                accessibilityLabel={`Catégorie ${item.label}`}
                accessibilityState={{ selected }}
                onPress={() => {
                  setCategory(item.id);
                  setToneEntry(undefined);
                }}
                style={{
                  minWidth: 44,
                  minHeight: 44,
                  alignItems: 'center',
                  justifyContent: 'center',
                  paddingHorizontal: spacing.sm,
                  borderRadius: radii.md,
                  backgroundColor: selected ? colors.primarySoft : 'transparent',
                }}
              >
                <Text style={{ color: selected ? colors.primary : colors.mutedText, fontSize: 21 }}>
                  {item.icon}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
      ) : null}
      {!compactSearch && toneEntry ? (
        <View
          accessibilityLabel={`Teintes de peau pour ${toneEntry.label}`}
          style={{
            position: 'absolute',
            zIndex: 2,
            top: 59,
            right: spacing.md,
            flexDirection: 'row',
            padding: spacing.xs,
            borderRadius: radii.pill,
            backgroundColor: colors.surface,
            borderWidth: 1,
            borderColor: colors.border,
            elevation: 4,
          }}
        >
          {skinTones.map((tone, index) => (
            <Pressable
              key={tone}
              accessibilityRole="button"
              accessibilityLabel={`Teinte de peau ${index + 1}`}
              onPress={() => selectEmoji(applySkinTone(toneEntry.emoji, tone))}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              <Text style={{ fontSize: 24 }}>{applySkinTone(toneEntry.emoji, tone)}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
      {!compactSearch ? <FlatList<EmojiEntry>
        key={`${category}-${columns}`}
        data={entries}
        numColumns={columns}
        keyboardShouldPersistTaps="always"
        showsVerticalScrollIndicator
        contentContainerStyle={{ paddingHorizontal: spacing.sm, paddingBottom: spacing.sm }}
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={item.label}
            onPress={() => {
              if (longPressedEmoji.current === item.emoji) {
                longPressedEmoji.current = undefined;
                return;
              }
              selectEmoji(item.emoji);
            }}
            onLongPress={item.tones ? () => {
              longPressedEmoji.current = item.emoji;
              setToneEntry(item);
              setTimeout(() => {
                if (longPressedEmoji.current === item.emoji) longPressedEmoji.current = undefined;
              }, 1200);
            } : undefined}
            delayLongPress={350}
            style={{ minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={{ fontSize: 26 }}>{item.emoji}</Text>
          </Pressable>
        )}
        ListEmptyComponent={
          <View style={{ minHeight: 70, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: colors.mutedText, fontSize: typography.secondary }}>
              {category === 'recent' && !query.trim() ? 'Tes emojis apparaîtront ici.' : 'Aucun emoji trouvé.'}
            </Text>
          </View>
        }
      /> : null}
    </View>
  );
}
