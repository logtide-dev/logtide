import { toast } from 'svelte-sonner';

export type ToastType = 'success' | 'error' | 'info' | 'warning';


export const toastStore = {
  success: (message: string, duration?: number) => {
    toast.success(message, { duration });
  },
  /** A success toast with one action button (a link to what was just created, say). */
  successWithAction: (message: string, action: { label: string; onClick: () => void }, duration?: number) => {
    toast.success(message, { duration, action: { label: action.label, onClick: action.onClick } });
  },
  error: (message: string, duration?: number) => {
    toast.error(message, { duration });
  },
  info: (message: string, duration?: number, position?: 'bottom-center') => {
    toast.info(message, { duration, ...(position && { position }) });
  },
  warning: (message: string, duration?: number) => {
    toast.warning(message, { duration });
  },
  dismiss: (id: string | number) => {
    toast.dismiss(id);
  },
  clear: () => {
    toast.dismiss();
  },
};
