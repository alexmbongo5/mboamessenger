import { useCallback } from 'react';
import * as ImagePicker from 'expo-image-picker';
import { manipulateAsync, SaveFormat } from 'expo-image-manipulator';
import { Linking, Platform } from 'react-native';

export type GroupAvatarSource = 'camera' | 'library';

export type GroupAvatarPickResult =
  | { status: 'selected'; uri: string; width: number; height: number; requiresCrop: boolean }
  | { status: 'cancelled' }
  | { status: 'permission-denied'; source: GroupAvatarSource };

export type GroupAvatarCrop = {
  originX: number;
  originY: number;
  width: number;
  height: number;
};

export function useGroupAvatarPicker() {
  const pick = useCallback(async (
    source: GroupAvatarSource,
  ): Promise<GroupAvatarPickResult> => {
    if (Platform.OS !== 'web') {
      const permission = source === 'camera'
        ? await ImagePicker.requestCameraPermissionsAsync()
        : await ImagePicker.requestMediaLibraryPermissionsAsync();
      if (!permission.granted) return { status: 'permission-denied', source };
    }

    const allowsEditing = Platform.OS !== 'web';
    const result = source === 'camera'
      ? await ImagePicker.launchCameraAsync({
          mediaTypes: ['images'],
          quality: 1,
          allowsEditing,
          ...(allowsEditing ? { aspect: [1, 1] as [number, number] } : {}),
        })
      : await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          quality: 1,
          allowsEditing,
          ...(allowsEditing ? { aspect: [1, 1] as [number, number] } : {}),
        });

    if (result.canceled) return { status: 'cancelled' };
    const asset = result.assets[0];
    if (!asset?.uri || asset.width < 1 || asset.height < 1) {
      throw new Error('L’image sélectionnée est illisible.');
    }

    if (Platform.OS === 'web') {
      return {
        status: 'selected',
        uri: asset.uri,
        width: asset.width,
        height: asset.height,
        requiresCrop: true,
      };
    }

    const cropSize = Math.min(asset.width, asset.height);
    const actions = [
      ...(asset.width === asset.height ? [] : [{
        crop: {
          originX: Math.floor((asset.width - cropSize) / 2),
          originY: Math.floor((asset.height - cropSize) / 2),
          width: cropSize,
          height: cropSize,
        },
      }]),
      { resize: { width: 640, height: 640 } },
    ];
    const prepared = await manipulateAsync(asset.uri, actions, {
      compress: 0.8,
      format: SaveFormat.JPEG,
    });
    return { status: 'selected', uri: prepared.uri, width: prepared.width, height: prepared.height, requiresCrop: false };
  }, []);

  const prepareCrop = useCallback(async (uri: string, crop: GroupAvatarCrop) => {
    if (
      !Number.isFinite(crop.originX) ||
      !Number.isFinite(crop.originY) ||
      !Number.isFinite(crop.width) ||
      !Number.isFinite(crop.height) ||
      crop.originX < 0 ||
      crop.originY < 0 ||
      crop.width < 1 ||
      crop.height < 1
    ) {
      throw new Error('Le recadrage de la photo est invalide.');
    }
    const result = await manipulateAsync(
      uri,
      [{ crop }, { resize: { width: 640, height: 640 } }],
      { compress: 0.8, format: SaveFormat.JPEG },
    );
    return result.uri;
  }, []);

  const fromWebFile = useCallback(async (file: File): Promise<GroupAvatarPickResult> => {
    if (Platform.OS !== 'web') throw new Error('Le dépôt de fichier est disponible sur le Web.');
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      throw new Error('Choisis une image JPEG, PNG ou WebP.');
    }
    if (file.size <= 0) throw new Error('Le fichier image est vide.');
    const uri = URL.createObjectURL(file);
    try {
      const dimensions = await new Promise<{ width: number; height: number }>((resolve, reject) => {
        const image = new window.Image();
        image.onload = () => resolve({ width: image.naturalWidth, height: image.naturalHeight });
        image.onerror = () => reject(new Error('L’image déposée est illisible.'));
        image.src = uri;
      });
      return { status: 'selected', uri, ...dimensions, requiresCrop: true };
    } catch (error) {
      URL.revokeObjectURL(uri);
      throw error;
    }
  }, []);

  const discard = useCallback((uri: string) => {
    if (Platform.OS === 'web' && uri.startsWith('blob:')) URL.revokeObjectURL(uri);
  }, []);

  const openSettings = useCallback(async () => {
    await Linking.openSettings();
  }, []);

  return { pick, prepareCrop, fromWebFile, discard, openSettings };
}
