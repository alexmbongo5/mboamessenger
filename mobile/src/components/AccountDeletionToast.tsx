import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useSessionLifecycleStore } from '../store/sessionLifecycle';
import { Toast } from './Toast';

const toastDurationMs = 3_200;

export function AccountDeletionToast() {
  const { t } = useTranslation('common');
  const visible = useSessionLifecycleStore((state) => state.accountDeletionSuccess);
  const clear = useSessionLifecycleStore((state) => state.clearAccountDeletionSuccess);

  useEffect(() => {
    if (!visible) return undefined;
    const timer = setTimeout(clear, toastDurationMs);
    return () => clearTimeout(timer);
  }, [clear, visible]);

  return (
    <Toast
      message={t('accountDeletion.success')}
      visible={visible}
      tone="success"
      allowAfterSessionEnd
    />
  );
}
