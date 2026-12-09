import Ionicons from '@expo/vector-icons/Ionicons';
import MaterialCommunityIcons from '@expo/vector-icons/MaterialCommunityIcons';
import { useTheme } from '../theme/ThemeProvider';
import { iconSizes } from '../theme/tokens';

export type AppIconName =
  | 'back'
  | 'camera'
  | 'attachment'
  | 'emoji'
  | 'keyboard'
  | 'microphone'
  | 'send'
  | 'search'
  | 'globe'
  | 'more'
  | 'call'
  | 'videoCall'
  | 'chat'
  | 'chats'
  | 'status'
  | 'profile'
  | 'settings'
  | 'close'
  | 'check'
  | 'checks'
  | 'clock'
  | 'reply'
  | 'forward'
  | 'mute'
  | 'speaker'
  | 'speakerMuted'
  | 'pin'
  | 'photo'
  | 'image'
  | 'document'
  | 'gallery'
  | 'audio'
  | 'location'
  | 'contact'
  | 'archive'
  | 'delete'
  | 'unread'
  | 'sun'
  | 'moon'
  | 'system'
  | 'lock'
  | 'mail'
  | 'info'
  | 'sync'
  | 'logout'
  | 'password'
  | 'eye'
  | 'eyeOff'
  | 'dotsHorizontal'
  | 'chevronRight'
  | 'chevronDown'
  | 'play'
  | 'pause'
  | 'download'
  | 'rotate'
  | 'flash'
  | 'flashOff'
  | 'sparkles'
  | 'users'
  | 'refresh'
  | 'share'
  | 'heart'
  | 'heartFilled'
  | 'phone'
  | 'crop'
  | 'trash'
  | 'warning'
  | 'checkCircle'
  | 'add'
  | 'cameraFilled'
  | 'galleryFilled'
  | 'documentFilled'
  | 'audioFilled'
  | 'locationFilled'
  | 'contactFilled'
  | 'emojiFilled'
  | 'settingsFilled'
  | 'profileFilled'
  | 'chatsFilled'
  | 'statusFilled'
  | 'photoFilled'
  | 'compose'
  | 'filter';

type IconDefinition =
  | { family: 'ion'; name: keyof typeof Ionicons.glyphMap }
  | { family: 'material'; name: keyof typeof MaterialCommunityIcons.glyphMap };

const iconMap: Record<AppIconName, IconDefinition> = {
  back: { family: 'ion', name: 'arrow-back-outline' },
  camera: { family: 'ion', name: 'camera-outline' },
  attachment: { family: 'ion', name: 'attach-outline' },
  emoji: { family: 'ion', name: 'happy-outline' },
  keyboard: { family: 'ion', name: 'keypad-outline' },
  microphone: { family: 'ion', name: 'mic-outline' },
  send: { family: 'ion', name: 'paper-plane-outline' },
  search: { family: 'ion', name: 'search-outline' },
  globe: { family: 'ion', name: 'globe-outline' },
  more: { family: 'ion', name: 'ellipsis-vertical' },
  call: { family: 'ion', name: 'call-outline' },
  videoCall: { family: 'ion', name: 'videocam-outline' },
  chat: { family: 'ion', name: 'chatbubble-outline' },
  chats: { family: 'ion', name: 'chatbubbles-outline' },
  status: { family: 'ion', name: 'ellipse-outline' },
  profile: { family: 'ion', name: 'person-circle-outline' },
  settings: { family: 'ion', name: 'settings-outline' },
  close: { family: 'ion', name: 'close' },
  check: { family: 'ion', name: 'checkmark' },
  checks: { family: 'ion', name: 'checkmark-done' },
  clock: { family: 'ion', name: 'time-outline' },
  reply: { family: 'ion', name: 'return-up-back-outline' },
  forward: { family: 'ion', name: 'arrow-redo-outline' },
  mute: { family: 'ion', name: 'notifications-off-outline' },
  speaker: { family: 'ion', name: 'volume-high' },
  speakerMuted: { family: 'ion', name: 'volume-mute' },
  pin: { family: 'material', name: 'pin-outline' },
  photo: { family: 'ion', name: 'image-outline' },
  image: { family: 'ion', name: 'images-outline' },
  document: { family: 'ion', name: 'document-text-outline' },
  gallery: { family: 'ion', name: 'images-outline' },
  audio: { family: 'ion', name: 'musical-notes-outline' },
  location: { family: 'ion', name: 'location-outline' },
  contact: { family: 'ion', name: 'person-add-outline' },
  archive: { family: 'ion', name: 'archive-outline' },
  delete: { family: 'ion', name: 'trash-outline' },
  unread: { family: 'ion', name: 'mail-unread-outline' },
  sun: { family: 'ion', name: 'sunny-outline' },
  moon: { family: 'ion', name: 'moon-outline' },
  system: { family: 'ion', name: 'contrast-outline' },
  lock: { family: 'ion', name: 'lock-closed-outline' },
  mail: { family: 'ion', name: 'mail-outline' },
  info: { family: 'ion', name: 'information-circle-outline' },
  sync: { family: 'ion', name: 'sync-outline' },
  logout: { family: 'ion', name: 'log-out-outline' },
  password: { family: 'ion', name: 'key-outline' },
  eye: { family: 'ion', name: 'eye-outline' },
  eyeOff: { family: 'ion', name: 'eye-off-outline' },
  dotsHorizontal: { family: 'ion', name: 'ellipsis-horizontal' },
  chevronRight: { family: 'ion', name: 'chevron-forward' },
  chevronDown: { family: 'ion', name: 'chevron-down' },
  play: { family: 'ion', name: 'play' },
  pause: { family: 'ion', name: 'pause' },
  download: { family: 'ion', name: 'download-outline' },
  rotate: { family: 'ion', name: 'refresh-outline' },
  flash: { family: 'ion', name: 'flash-outline' },
  flashOff: { family: 'ion', name: 'flash-off-outline' },
  sparkles: { family: 'ion', name: 'sparkles-outline' },
  users: { family: 'ion', name: 'people-outline' },
  refresh: { family: 'ion', name: 'refresh' },
  share: { family: 'ion', name: 'share-social-outline' },
  heart: { family: 'ion', name: 'heart-outline' },
  heartFilled: { family: 'ion', name: 'heart' },
  phone: { family: 'ion', name: 'call' },
  crop: { family: 'ion', name: 'crop-outline' },
  trash: { family: 'ion', name: 'trash' },
  warning: { family: 'ion', name: 'warning-outline' },
  checkCircle: { family: 'ion', name: 'checkmark-circle' },
  add: { family: 'ion', name: 'add' },
  compose: { family: 'ion', name: 'create-outline' },
  filter: { family: 'ion', name: 'options-outline' },
  cameraFilled: { family: 'ion', name: 'camera' },
  galleryFilled: { family: 'ion', name: 'images' },
  documentFilled: { family: 'ion', name: 'document-text' },
  audioFilled: { family: 'ion', name: 'musical-notes' },
  locationFilled: { family: 'ion', name: 'location' },
  contactFilled: { family: 'ion', name: 'person-add' },
  emojiFilled: { family: 'ion', name: 'happy' },
  settingsFilled: { family: 'ion', name: 'settings' },
  profileFilled: { family: 'ion', name: 'person-circle' },
  chatsFilled: { family: 'ion', name: 'chatbubbles' },
  statusFilled: { family: 'ion', name: 'ellipse' },
  photoFilled: { family: 'ion', name: 'image' },
};

type AppIconProps = {
  name: AppIconName;
  size?: number;
  color?: string;
  accessibilityLabel?: string;
};

export function AppIcon({
  name,
  size = iconSizes.standard,
  color,
  accessibilityLabel,
}: AppIconProps) {
  const { colors } = useTheme();
  const icon = iconMap[name];
  const resolvedColor = color ?? colors.primary;
  const accessibilityProps = accessibilityLabel
    ? { accessible: true, accessibilityLabel }
    : {};
  return icon.family === 'ion' ? (
    <Ionicons
      name={icon.name}
      size={size}
      color={resolvedColor}
      {...accessibilityProps}
    />
  ) : (
    <MaterialCommunityIcons
      name={icon.name}
      size={size}
      color={resolvedColor}
      {...accessibilityProps}
    />
  );
}
