import { t } from './i18n';
import type { CompletionNotice } from './villageCompletion';

export const COMPLETION_NOTICE_MS = 8_000;

/** The live region stays mounted; each entry owns its own dismissal lifecycle. */
export class CompletionToasts {
  private readonly entries = new Set<() => void>();

  constructor(private readonly region: HTMLElement | null) {
    region?.setAttribute('aria-label', t('completion.region'));
  }

  show(notice: CompletionNotice): void {
    if (!this.region) return;
    const item = document.createElement('div');
    item.className = 'completion-notice';
    item.dataset.completionId = notice.id;

    const message = document.createElement('span');
    message.textContent = notice.message;
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t('completion.dismiss');
    button.setAttribute('aria-label', t('completion.dismissNamed', { message: notice.message }));
    item.append(message, button);

    let timer: ReturnType<typeof setTimeout>;
    const arm = () => {
      timer = setTimeout(dismiss, COMPLETION_NOTICE_MS);
    };
    const pause = () => clearTimeout(timer);
    const dismiss = () => {
      pause();
      button.removeEventListener('click', dismiss);
      button.removeEventListener('focus', pause);
      button.removeEventListener('blur', arm);
      item.remove();
      this.entries.delete(dismiss);
    };
    button.addEventListener('click', dismiss);
    button.addEventListener('focus', pause);
    button.addEventListener('blur', arm);
    this.entries.add(dismiss);
    this.region.append(item);
    arm();
  }

  dispose(): void {
    for (const dismiss of this.entries) dismiss();
  }
}
