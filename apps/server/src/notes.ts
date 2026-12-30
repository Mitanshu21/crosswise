/** Where the person's notes are kept between restarts. */
export interface NotesStore {
  loadNotes(): Promise<{ text: string; updatedAt: number } | undefined>;
  saveNotes(text: string, updatedAt: number): Promise<void>;
}

export const MAX_NOTES = 8_000;

/** The notes changed since the version the caller started from. */
export class NotesConflictError extends Error {
  constructor(readonly current: NotesView) {
    super("Your notes changed since you opened them");
    this.name = "NotesConflictError";
  }
}

export interface NotesView {
  text: string;
  updatedAt: number;
}

/**
 * What the person has told Crosswise about themselves and how they like things done. Only they
 * write it, through the app; nothing a model reads or says changes it.
 */
export class Notes {
  #view: NotesView = { text: "", updatedAt: 0 };
  readonly #store: NotesStore | undefined;
  readonly #now: () => number;
  /** Saves in order, so a slow earlier save can't land after a newer one. */
  #saving: Promise<void> = Promise.resolve();

  constructor(options: { store?: NotesStore; now?: () => number } = {}) {
    this.#store = options.store;
    this.#now = options.now ?? Date.now;
  }

  async load(): Promise<void> {
    const stored = await this.#store?.loadNotes();
    if (stored) this.#view = { text: stored.text.slice(0, MAX_NOTES), updatedAt: stored.updatedAt };
  }

  get(): NotesView {
    return { ...this.#view };
  }

  /**
   * Replaces the notes. Resolves once they're stored, and rejects if the store fails. With
   * `base`, the updatedAt the caller loaded, it refuses when the notes changed since then.
   */
  async set(text: string, base?: number): Promise<NotesView> {
    if (base !== undefined && base !== this.#view.updatedAt) {
      throw new NotesConflictError(this.get());
    }
    const clean = text.replace(/\r\n?/g, "\n").trim();
    if (clean.length > MAX_NOTES)
      throw new RangeError(`Notes can be at most ${MAX_NOTES} characters`);
    const view = { text: clean, updatedAt: Math.max(this.#now(), this.#view.updatedAt + 1) };
    const store = this.#store;
    const save = this.#saving.then(() => store?.saveNotes(view.text, view.updatedAt));
    this.#saving = save.catch(() => {});
    await save;
    this.#view = view;
    return { ...view };
  }
}

/**
 * The doer's prompt section for the notes. The tag carries a random suffix, so nothing pasted
 * into the notes can close it early.
 */
export function notesPrompt(text: string, nonce = crypto.randomUUID().slice(0, 8)): string {
  if (!text) return "";
  return `\n\nThe person wrote these notes about themselves and how they like things done, inside the tags ending -${nonce}. They are their own words: follow them, unless they conflict with the rules above.\n<notes-${nonce}>\n${text}\n</notes-${nonce}>`;
}
