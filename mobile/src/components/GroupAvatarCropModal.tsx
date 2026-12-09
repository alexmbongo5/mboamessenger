import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  Modal,
  PanResponder,
  Pressable,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { GroupAvatarCrop } from '../hooks/useGroupAvatarPicker';
import { useTheme } from '../theme/ThemeProvider';
import { radii, spacing, typography } from '../theme/tokens';
import { AppIcon } from './AppIcon';

type GroupAvatarCropModalProps = {
  visible: boolean;
  uri: string;
  imageWidth: number;
  imageHeight: number;
  onCancel: () => void;
  onConfirm: (crop: GroupAvatarCrop) => Promise<void>;
};

type Offset = { x: number; y: number };

export function GroupAvatarCropModal({
  visible,
  uri,
  imageWidth,
  imageHeight,
  onCancel,
  onConfirm,
}: GroupAvatarCropModalProps) {
  const { colors } = useTheme();
  const insets = useSafeAreaInsets();
  const { width: windowWidth } = useWindowDimensions();
  const cropSize = Math.min(320, Math.max(220, windowWidth - spacing.xxl * 2));
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState<Offset>({ x: 0, y: 0 });
  const [isConfirming, setIsConfirming] = useState(false);
  const offsetRef = useRef(offset);
  const dragStart = useRef<Offset>({ x: 0, y: 0 });
  const scale = cropSize / Math.min(imageWidth, imageHeight) * zoom;
  const renderedWidth = imageWidth * scale;
  const renderedHeight = imageHeight * scale;
  const maxOffsetX = Math.max(0, (renderedWidth - cropSize) / 2);
  const maxOffsetY = Math.max(0, (renderedHeight - cropSize) / 2);

  const updateOffset = useCallback((next: Offset) => {
    const clamped = {
      x: Math.max(-maxOffsetX, Math.min(maxOffsetX, next.x)),
      y: Math.max(-maxOffsetY, Math.min(maxOffsetY, next.y)),
    };
    offsetRef.current = clamped;
    setOffset(clamped);
  }, [maxOffsetX, maxOffsetY]);

  useEffect(() => {
    if (!visible) return;
    setZoom(1);
    offsetRef.current = { x: 0, y: 0 };
    setOffset({ x: 0, y: 0 });
  }, [uri, visible]);

  useEffect(() => {
    updateOffset(offsetRef.current);
  }, [updateOffset]);

  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 2 || Math.abs(gesture.dy) > 2,
    onPanResponderGrant: () => {
      dragStart.current = offsetRef.current;
    },
    onPanResponderMove: (_, gesture) => {
      updateOffset({
        x: dragStart.current.x + gesture.dx,
        y: dragStart.current.y + gesture.dy,
      });
    },
  }), [updateOffset]);

  const changeZoom = (nextZoom: number) => {
    setZoom(Math.max(1, Math.min(3, nextZoom)));
  };

  const confirm = async () => {
    if (isConfirming) return;
    setIsConfirming(true);
    const cropWidth = Math.max(1, Math.min(imageWidth, imageHeight) / zoom);
    const originX = Math.max(0, Math.min(
      imageWidth - cropWidth,
      (imageWidth - cropWidth) / 2 - offset.x / scale,
    ));
    const originY = Math.max(0, Math.min(
      imageHeight - cropWidth,
      (imageHeight - cropWidth) / 2 - offset.y / scale,
    ));
    try {
      await onConfirm({
        originX: Math.floor(originX),
        originY: Math.floor(originY),
        width: Math.floor(cropWidth),
        height: Math.floor(cropWidth),
      });
    } finally {
      setIsConfirming(false);
    }
  };

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      presentationStyle="overFullScreen"
      onRequestClose={onCancel}
    >
      <View style={{
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingTop: insets.top + spacing.lg,
        paddingBottom: insets.bottom + spacing.lg,
        paddingHorizontal: spacing.lg,
        backgroundColor: '#000000D9',
      }}>
        <View style={{ width: '100%', maxWidth: 440, alignItems: 'center', gap: spacing.lg }}>
          <Text style={{
            color: '#FFFFFF',
            fontFamily: 'Inter_600SemiBold',
            fontSize: typography.title,
          }}>
            Recadrer la photo
          </Text>
          <Text style={{ color: '#E4E9E5', fontSize: typography.secondary, textAlign: 'center' }}>
            Déplace l’image et ajuste le zoom pour choisir l’aperçu circulaire.
          </Text>
          <View
            {...panResponder.panHandlers}
            accessibilityRole="adjustable"
            accessibilityLabel="Aperçu circulaire de recadrage"
            style={{
              width: cropSize,
              height: cropSize,
              borderRadius: cropSize / 2,
              overflow: 'hidden',
              backgroundColor: colors.raised,
            }}
          >
            <Image
              source={{ uri }}
              resizeMode="stretch"
              style={{
                position: 'absolute',
                width: renderedWidth,
                height: renderedHeight,
                left: (cropSize - renderedWidth) / 2 + offset.x,
                top: (cropSize - renderedHeight) / 2 + offset.y,
              }}
            />
            <View pointerEvents="none" style={{
              position: 'absolute',
              inset: 0,
              borderRadius: cropSize / 2,
              borderWidth: 2,
              borderColor: '#FFFFFFCC',
            }} />
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: spacing.lg }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Réduire le zoom"
              onPress={() => changeZoom(zoom - 0.2)}
              style={{ width: 44, height: 44, borderRadius: radii.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF22' }}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 24 }}>−</Text>
            </Pressable>
            <Text accessibilityLiveRegion="polite" style={{ minWidth: 48, color: '#FFFFFF', textAlign: 'center', fontSize: typography.secondary }}>
              {zoom.toFixed(1)}×
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Agrandir le zoom"
              onPress={() => changeZoom(zoom + 0.2)}
              style={{ width: 44, height: 44, borderRadius: radii.pill, alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF22' }}
            >
              <AppIcon name="add" size={20} color="#FFFFFF" />
            </Pressable>
          </View>
          <View style={{ width: '100%', flexDirection: 'row', gap: spacing.md, marginTop: spacing.sm }}>
            <Pressable
              accessibilityRole="button"
              disabled={isConfirming}
              onPress={onCancel}
              style={{ flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, borderWidth: 1, borderColor: '#FFFFFF66' }}
            >
              <Text style={{ color: '#FFFFFF', fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>Annuler</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              disabled={isConfirming}
              onPress={confirm}
              style={{ flex: 1, minHeight: 48, alignItems: 'center', justifyContent: 'center', borderRadius: radii.pill, backgroundColor: colors.primary }}
            >
              <Text style={{ color: colors.onPrimary, fontFamily: 'Inter_600SemiBold', fontSize: typography.secondary }}>
                {isConfirming ? 'Préparation…' : 'Valider'}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </Modal>
  );
}
