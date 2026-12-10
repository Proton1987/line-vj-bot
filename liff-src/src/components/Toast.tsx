import { toastShow, toastText } from '../state/store';

export function Toast() {
  return (
    <div class={`toast${toastShow.value ? ' show' : ''}`} id="toast" role="status" aria-live="polite">
      {toastText.value}
    </div>
  );
}