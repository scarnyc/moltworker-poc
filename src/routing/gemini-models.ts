/**
 * Gemini model constants — single source of truth.
 *
 * All Worker-side Gemini API calls import the model name from here.
 * When Google sunsets a model, update this one file.
 */

/** Cost-efficient model for summarization, memory composition, and session summaries */
export const GEMINI_SUMMARIZATION_MODEL = "gemini-3.1-flash-lite-preview";
