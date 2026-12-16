export const DIALOG_CALLBACK = { close: 'onClose', confirm: 'onConfirm', action: 'onAction' };

export function createDialogQueue() {
  const pending = [];
  let nextId = 0;
  return {
    enqueue(dialog) {
      pending.push({ id: ++nextId, dialog });
    },
    current() {
      return pending[0] ?? null;
    },
    settle(kind, value) {
      const entry = pending.shift();
      entry?.dialog[kind]?.(value);
    },
  };
}

export function normalizeErrorDialog(value, translate) {
  if (typeof value === 'string') return { message: value };
  if (typeof value?.key === 'string') {
    return { get message() { return translate(value.key, value.params); } };
  }
  return value;
}
