import type { RefObject } from 'react';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { AppIcon } from './AppIcon';
import { AppIconButton } from './AppIconButton';
import Animated, { FadeIn, LinearTransition } from 'react-native-reanimated';
import {
  Platform,
  Pressable,
  TextInput,
  View,
  type GestureResponderEvent,
} from 'react-native';

type ChatInputBarProps = {
  variant?: 'chat' | 'story-reply';
  inputRef: RefObject<TextInput | null>;
  value: string;
  inputHeight: number;
  minInputHeight: number;
  maxInputHeight: number;
  inputLineHeight: number;
  selection: { start: number; end: number };
  emojiVisible: boolean;
  isLoading: boolean;
  isRecording: boolean;
  isRecordingLocked: boolean;
  allowNonTextMessages?: boolean;
  placeholder?: string;
  inputAccessibilityLabel?: string;
  inputAccessibilityHint?: string;
  onChangeText: (value: string) => void;
  onSelectionChange: (selection: { start: number; end: number }) => void;
  onInputFocus: () => void;
  onInputBlur?: () => void;
  onInputContentSizeChange: (height: number) => void;
  onToggleEmoji?: () => void;
  onOpenAttachments?: () => void;
  onOpenCamera?: () => void;
  onSendPressIn?: (event: GestureResponderEvent) => void;
  onSendLongPress?: () => void;
  onSendTouchMove?: (event: GestureResponderEvent) => void;
  onSendPressOut?: () => void;
  onSend: () => void;
  onStartVoiceRecording?: () => void;
};

export function ChatInputBar({
  variant = 'chat',
  inputRef,
  value,
  inputHeight,
  minInputHeight,
  maxInputHeight,
  inputLineHeight,
  selection,
  emojiVisible,
  isLoading,
  isRecording,
  isRecordingLocked,
  allowNonTextMessages = true,
  placeholder = 'Écrire un message',
  inputAccessibilityLabel = 'Écrire un message',
  inputAccessibilityHint = 'Saisis un message ou une adresse web. Jusqu’à cinq lignes visibles, puis défilement. Maximum 4 000 caractères.',
  onChangeText,
  onSelectionChange,
  onInputFocus,
  onInputBlur,
  onInputContentSizeChange,
  onToggleEmoji,
  onOpenAttachments,
  onOpenCamera,
  onSendPressIn,
  onSendLongPress,
  onSendTouchMove,
  onSendPressOut,
  onSend,
  onStartVoiceRecording,
}: ChatInputBarProps) {
  const { colors } = useTheme();
  const hasText = Boolean(value.trim());
  const isStoryReply = variant === 'story-reply';

  return (
    <View
      style={{
        minHeight: 64,
        flexDirection: 'row',
        alignItems: 'flex-end',
        paddingHorizontal: spacing.sm,
        paddingVertical: spacing.sm,
        borderTopWidth: 1,
        borderTopColor: colors.border,
        backgroundColor: colors.surface,
        gap: 5,
      }}
    >
      {!isRecording ? (
        <View
          style={{
            flex: 1,
            minHeight: 52,
            flexDirection: 'row',
            alignItems: 'flex-end',
            paddingHorizontal: 3,
            paddingVertical: 4,
            borderRadius: radii.xl,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.raised,
          }}
        >
          {!isStoryReply && allowNonTextMessages ? (
            <AppIconButton
              name={emojiVisible ? 'keyboard' : 'emoji'}
              label={emojiVisible ? 'Afficher le clavier' : 'Choisir un emoji'}
              onPress={() => onToggleEmoji?.()}
              color={emojiVisible ? colors.primary : colors.mutedText}
              selected={emojiVisible}
            />
          ) : null}
          <TextInput
            ref={inputRef}
            accessibilityLabel={inputAccessibilityLabel}
            accessibilityHint={inputAccessibilityHint}
            value={value}
            onChangeText={onChangeText}
            onSelectionChange={(event) => onSelectionChange(event.nativeEvent.selection)}
            selection={selection}
            onFocus={onInputFocus}
            onBlur={onInputBlur}
            editable={!isLoading}
            multiline
            maxLength={4000}
            placeholder={placeholder}
            placeholderTextColor={colors.mutedText}
            textAlignVertical="center"
            scrollEnabled={inputHeight >= maxInputHeight}
            style={{
              flex: 1,
              height: inputHeight,
              minHeight: minInputHeight,
              maxHeight: maxInputHeight,
              paddingHorizontal: spacing.md,
              paddingVertical: spacing.xs,
              backgroundColor: 'transparent',
              color: colors.text,
              fontFamily: 'Inter_400Regular',
              fontSize: Platform.OS === 'web' ? Math.max(16, typography.body) : typography.body,
              lineHeight: inputLineHeight,
            }}
            onContentSizeChange={(event) =>
              onInputContentSizeChange(event.nativeEvent.contentSize.height)
            }
          />
          {!isStoryReply ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Joindre un fichier"
              onPress={onOpenAttachments}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              <AppIcon name="attachment" size={22} color={colors.mutedText} />
            </Pressable>
          ) : null}
          {!isStoryReply && allowNonTextMessages && !hasText ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Prendre une photo"
              onPress={onOpenCamera}
              style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center' }}
            >
              <AppIcon name="camera" size={22} color={colors.mutedText} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {!isRecording || !isRecordingLocked ? (
        <Animated.View
          key={hasText || isStoryReply ? 'send' : 'record'}
          entering={FadeIn.duration(200)}
          layout={LinearTransition.duration(200)}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={isStoryReply ? 'Envoyer la réponse à la story' : hasText ? 'Envoyer le message' : allowNonTextMessages ? 'Maintenir pour enregistrer un vocal' : 'Écris un message'}
            accessibilityHint={isStoryReply ? 'Envoie le texte saisi à la discussion liée à cette story' : hasText ? 'Envoie le texte saisi' : 'Glisse vers la gauche pour annuler ou vers le haut pour verrouiller'}
            accessibilityState={{ disabled: (isStoryReply && (!hasText || isLoading)) || (!allowNonTextMessages && !hasText) }}
            disabled={(isStoryReply && (!hasText || isLoading)) || (!allowNonTextMessages && !hasText)}
            onPressIn={isStoryReply || !allowNonTextMessages ? undefined : onSendPressIn}
            onLongPress={isStoryReply || !allowNonTextMessages ? undefined : onSendLongPress}
            delayLongPress={350}
            onTouchMove={isStoryReply || !allowNonTextMessages ? undefined : onSendTouchMove}
            onPressOut={isStoryReply || !allowNonTextMessages ? undefined : onSendPressOut}
            onPress={() => hasText ? onSend() : (isStoryReply || !allowNonTextMessages ? undefined : onStartVoiceRecording?.())}
            style={({ pressed }) => ({
              width: 46,
              height: 46,
              alignItems: 'center',
              justifyContent: 'center',
              borderRadius: radii.pill,
              backgroundColor: colors.primary,
              opacity: isStoryReply && (!hasText || isLoading) ? 0.55 : pressed ? 0.82 : 1,
            })}
          >
            <AppIcon name={hasText || isStoryReply || !allowNonTextMessages ? 'send' : 'microphone'} size={20} color={colors.onPrimary} />
          </Pressable>
        </Animated.View>
      ) : null}
    </View>
  );
}
