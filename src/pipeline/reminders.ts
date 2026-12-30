/** The words with which the clerk repeats an event that still stands, and what tells such a repeat from a new event. */
export const REMINDER = "Reminder, this still stands: ";

/** Whether the event only reminds a manager of a worker's question that has an event of its own. Reminders of other events start with the same words. */
export function isQuestionReminder(event: { readonly type: string; readonly detail: string }): boolean {
  return event.type === "worker-question" && event.detail.startsWith(REMINDER);
}
