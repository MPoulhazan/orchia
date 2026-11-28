/**
 * Claude's questions (AskUserQuestion) as Orchia may answer them from the phone: only by picking
 * among the options Claude offered. Anything needing free text stays in the terminal. No model call.
 */

export interface QuestionOption {
  label: string;
  description: string;
}

export interface Question {
  question: string;
  header: string;
  multiSelect: boolean;
  options: QuestionOption[];
}

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 6;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** The questions of an AskUserQuestion call, or null when they are not the expected shape. */
export function readQuestions(input: unknown): Question[] | null {
  const raw = (input as { questions?: unknown })?.questions;
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_QUESTIONS) return null;
  const questions: Question[] = [];
  for (const q of raw) {
    const question = text(q?.question);
    const options = Array.isArray(q?.options) ? q.options.map((o: any) => ({ label: text(o?.label), description: text(o?.description) })) : [];
    if (!question || options.length < 2 || options.length > MAX_OPTIONS || options.some((o: QuestionOption) => !o.label)) return null;
    if (new Set(options.map((o: QuestionOption) => o.label)).size !== options.length) return null;
    questions.push({ question, header: text(q?.header), multiSelect: q?.multiSelect === true, options });
  }
  // Answers are keyed by the question's text: two identical questions could not be told apart.
  return new Set(questions.map((q) => q.question)).size === questions.length ? questions : null;
}

/**
 * The `answers` Claude Code takes (question text → chosen label, several joined with ", "), from the
 * labels picked for each question; or why they don't fit: a question left out, a label Claude did not
 * offer, several labels on a single-choice question.
 */
export function answersFor(questions: Question[], picked: Record<string, unknown>): { answers: Record<string, string> } | { error: string } {
  if (!picked || typeof picked !== 'object') return { error: 'Malformed answer' };
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const raw = picked[q.question];
    const labels = Array.isArray(raw) ? raw.map(text) : [];
    if (!labels.length) return { error: `"${q.header || q.question}" has no answer.` };
    if (!q.multiSelect && labels.length > 1) return { error: `"${q.header || q.question}" takes one answer.` };
    if (new Set(labels).size !== labels.length || labels.some((l) => !q.options.some((o) => o.label === l))) {
      return { error: 'Only the options Claude offered can be picked from Orchia Cloud.' };
    }
    // In the order Claude listed them.
    answers[q.question] = q.options.filter((o) => labels.includes(o.label)).map((o) => o.label).join(', ');
  }
  if (Object.keys(picked).some((k) => !questions.some((q) => q.question === k))) return { error: 'Malformed answer' };
  return { answers };
}
