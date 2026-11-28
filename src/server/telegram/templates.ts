import type { Queryable } from "../db/types";
import { getSetting } from "../services/settings";
import { DEFAULT_TEMPLATES, renderTemplate, type TemplateVars } from "./messages.uk";

export type Templates = Record<string, string>;

/** The default Ukrainian texts, overridden key by key by the admin-edited setting `client_messages`. */
export async function loadClientTemplates(db: Queryable): Promise<Templates> {
  const overrides = await getSetting(db, "client_messages");
  if (overrides && typeof overrides === "object" && !Array.isArray(overrides)) {
    const texts = Object.entries(overrides).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== "");
    return { ...DEFAULT_TEMPLATES, ...Object.fromEntries(texts) };
  }
  return DEFAULT_TEMPLATES;
}

/** Renders a template by key, or returns null when no such template exists. Values are HTML-escaped. */
export function renderText(templates: Templates, key: string, vars: TemplateVars = {}): string | null {
  const template = templates[key] ?? DEFAULT_TEMPLATES[key];
  return template === undefined ? null : renderTemplate(template, vars);
}
