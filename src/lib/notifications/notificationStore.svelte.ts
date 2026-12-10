// The app's notice channel: producers push {kind, text} and the store owns the
// corner toasts, the session history behind the bell, and the lifetimes. It
// never rewrites a message — the producer owns its wording.
export type NoticeKind = "info" | "warning" | "error";

export interface Notice {
  id: string;
  kind: NoticeKind;
  text: string;
  at: number;
  // How many times a grouped notice was pushed inside the coalescing window.
  count: number;
  group: string | null;
}

export interface NoticeInput {
  kind: NoticeKind;
  text: string;
  // Coalescing key: the same group AND text inside COALESCE_MS counts on the
  // live toast instead of stacking a second one. No group, no coalescing.
  group?: string;
  // Stable key for producers that can push the same notice twice: a known id
  // makes the push a no-op.
  id?: string;
}

export const INFO_LIFETIME_MS = 8000;
export const WARNING_LIFETIME_MS = 12000;
export const MAX_TOASTS = 3;
export const MAX_HISTORY = 50;
export const COALESCE_MS = 2000;

// null = stays until dismissed.
const LIFETIMES: Record<NoticeKind, number | null> = {
  info: INFO_LIFETIME_MS,
  warning: WARNING_LIFETIME_MS,
  error: null,
};

const timers = new Map<string, ReturnType<typeof setTimeout>>();
let seq = 0;

function cancel(id: string): void {
  const timer = timers.get(id);
  if (timer === undefined) return;
  clearTimeout(timer);
  timers.delete(id);
}

function arm(notice: Notice): void {
  const lifetime = LIFETIMES[notice.kind];
  if (lifetime === null) return;
  cancel(notice.id);
  timers.set(
    notice.id,
    setTimeout(() => {
      timers.delete(notice.id);
      // Faded out of the screen, kept in the history.
      notificationStore.toasts = notificationStore.toasts.filter((entry) => entry.id !== notice.id);
    }, lifetime),
  );
}

export const notificationStore = $state({
  toasts: [] as Notice[],
  history: [] as Notice[],

  // The bell badge: how much this stage has reported this session.
  get bellCount(): number {
    return this.history.length;
  },

  push(input: NoticeInput): void {
    const known =
      input.id !== undefined &&
      (this.toasts.some((entry) => entry.id === input.id) ||
        this.history.some((entry) => entry.id === input.id));
    if (known) return;

    if (input.group !== undefined) {
      const live = this.toasts.find((entry) => entry.group === input.group && entry.text === input.text);
      if (live !== undefined && Date.now() - live.at <= COALESCE_MS) {
        live.count += 1;
        live.at = Date.now();
        arm(live);
        return;
      }
    }

    const notice: Notice = {
      id: input.id ?? `notice-${++seq}`,
      kind: input.kind,
      text: input.text,
      at: Date.now(),
      count: 1,
      group: input.group ?? null,
    };
    this.toasts.unshift(notice);
    this.history.unshift(notice);
    while (this.toasts.length > MAX_TOASTS) {
      const dropped = this.toasts.pop()!;
      cancel(dropped.id);
    }
    dropOverflow();
    arm(notice);
  },

  dismiss(id: string): void {
    cancel(id);
    this.toasts = this.toasts.filter((entry) => entry.id !== id);
    this.history = this.history.filter((entry) => entry.id !== id);
  },

  clearAll(): void {
    for (const id of timers.keys()) cancel(id);
    this.toasts = [];
    this.history = [];
  },

  // Hovering a toast stops its lifetime without keeping the timer's remainder.
  pause(id: string): void {
    cancel(id);
  },

  resume(id: string): void {
    const live = this.toasts.find((entry) => entry.id === id);
    if (live !== undefined) arm(live);
  },
});

// The cap never silently drops an error: the oldest info/warning goes first,
// and only an all-error history drops an error.
function dropOverflow(): void {
  while (notificationStore.history.length > MAX_HISTORY) {
    const history = notificationStore.history;
    let index = history.length - 1;
    for (let i = history.length - 1; i >= 0; i -= 1) {
      if (history[i].kind !== "error") {
        index = i;
        break;
      }
    }
    notificationStore.history = history.filter((_, i) => i !== index);
  }
}
