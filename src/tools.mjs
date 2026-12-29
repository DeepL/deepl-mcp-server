import { z } from "zod";
import { writingStyles, writingTones } from "./writing.mjs";

// Descriptive text for reuse in our tools
const languageCodeDescription =
  "language code, in standard ISO-639-1 format (e.g. 'en-US', 'de', 'fr')";
const sourceLanguageCodeDescription =
  "language code, in standard ISO-639-1 format (e.g. 'en', 'de', 'fr')";
const glossaryLanguageCodeDescription =
  "language code, in standard ISO-639-1 format without a regional variant (e.g. 'en', 'de', 'fr')";
const glossaryEntriesGuidance =
  "This does not fetch any glossary entries. Use the get-glossary-dictionary-entries tool to fetch entries.";
const styleRuleDescription =
  "Style rule ID to apply. Use the list-style-rules tool to discover available style rules.";

const glossaryId = z.string().describe("The unique identifier of the glossary");
const dictionaryLangs = {
  sourceLangCode: z.string().describe(`source ${glossaryLanguageCodeDescription}`),
  targetLangCode: z.string().describe(`target ${glossaryLanguageCodeDescription}`),
};
const glossaryEntries = {
  entries: z
    .string()
    .min(1)
    .describe(
      "The entries, in the format named by entriesFormat. For 'tsv' that is one entry per line, source term and target term separated by a literal tab character, e.g. \"cloud\\tCloud\\nkey\\tSchlüssel\". Every source term must be unique.",
    ),
  entriesFormat: z
    .enum(["tsv", "csv"])
    .optional()
    .describe("Format of entries: 'tsv' (default, tab-separated, one entry per line) or 'csv'"),
};

const formalityTypes = /** @type {const} */ ([
  "less",
  "more",
  "default",
  "prefer_less",
  "prefer_more",
]);

/**
 * Text inputs take a single string or an array of strings, each handled independently
 * @param {string} verb
 */
function textInput(verb) {
  return z
    .union([z.string(), z.array(z.string())])
    .describe(`Text to ${verb}, as a single string or an array of strings handled independently`);
}

export function registerTools(server, handlers) {
  server.tool(
    "get-source-languages",
    "Get list of available source languages for translation",
    handlers.getSourceLanguages,
  );

  server.tool(
    "get-target-languages",
    "Get list of available target languages for translation",
    handlers.getTargetLanguages,
  );

  server.tool(
    "translate-text",
    "Translate text to a target language using DeepL API. Review all available optional parameters and use those applicable to your scenario for best results. When the translation includes a glossary, you must specify the source language as well as the target language. If the user requests a glossary by name instead of by id, you can use the list-glossaries tool to get a name for each id.",
    {
      text: textInput("translate"),
      sourceLangCode: z
        .string()
        .optional()
        .describe(`source ${sourceLanguageCodeDescription}, or leave empty for auto-detection`),
      targetLangCode: z.string().describe("target " + languageCodeDescription),
      formality: z
        .enum(formalityTypes)
        .optional()
        .describe(
          "Controls formality: 'less' for informal, 'more' for formal/polite, 'prefer_less'/'prefer_more' to prefer but fall back to default",
        ),
      glossaryId: z
        .string()
        .optional()
        .describe("Glossary ID to ensure consistent terminology translation"),
      styleId: z.string().optional().describe(styleRuleDescription),
      context: z
        .string()
        .optional()
        .describe(
          "Recommended: describe what this text is about (e.g., 'Technical documentation for a software API'). Improves translation accuracy but is not itself translated.",
        ),
      preserveFormatting: z
        .boolean()
        .optional()
        .describe(
          "Set to true to preserve original formatting - recommended for markdown, code blocks, HTML, or any structured text",
        ),
      splitSentences: z
        .enum(["0", "1", "nonewlines"])
        .optional()
        .describe(
          "Sentence splitting: '0' disables, '1' (default) splits on punctuation and newlines, 'nonewlines' splits on punctuation but not on newlines",
        ),
      customInstructions: z
        .array(z.string())
        .optional()
        .describe(
          "Array of custom instructions to guide translation style (max 10 instructions, 300 chars each)",
        ),
    },
    handlers.translateText,
  );

  server.tool(
    "get-writing-styles",
    "Get list of writing styles the DeepL API can use while rephrasing text",
    handlers.getWritingStyles,
  );

  server.tool(
    "get-writing-tones",
    "Get list of writing tones the DeepL API can use while rephrasing text",
    handlers.getWritingTones,
  );

  server.tool(
    "rephrase-text",
    "Rephrase text in the same language, or into a different language, using DeepL API",
    {
      text: textInput("rephrase"),
      targetLangCode: z
        .string()
        .optional()
        .describe(
          `target ${languageCodeDescription} to rephrase into a different language, or leave empty to keep the original language`,
        ),
      style: z.enum(writingStyles).optional().describe("Writing style for rephrasing"),
      tone: z.enum(writingTones).optional().describe("Writing tone for rephrasing"),
    },
    handlers.rephraseText,
  );

  server.tool(
    "translate-document",
    "Translate a document file using DeepL API",
    {
      inputFile: z.string().describe("Path to the input document file to translate"),
      outputFile: z
        .string()
        .optional()
        .describe(
          "Path where the translated document will be saved (if not provided, will be auto-generated)",
        ),
      sourceLangCode: z
        .string()
        .optional()
        .describe(`source ${sourceLanguageCodeDescription}, or leave empty for auto-detection`),
      targetLangCode: z.string().describe("target " + languageCodeDescription),
      formality: z
        .enum(["less", "more", "default", "prefer_less", "prefer_more"])
        .optional()
        .describe("Controls whether translations should lean toward informal or formal language"),
      glossaryId: z.string().optional().describe("ID of glossary to use for translation"),
      styleId: z.string().optional().describe(styleRuleDescription),
      outputFormat: z
        .string()
        .optional()
        .describe(
          "Desired output file format (e.g. 'pdf'), or leave empty to keep the input format. Only some conversions are supported.",
        ),
    },
    handlers.translateDocument,
  );

  server.tool(
    "list-glossaries",
    "Get a list of all glossaries with metadata for each - name, dictionaries available, and creation time. " +
      glossaryEntriesGuidance,
    handlers.listGlossaries,
  );

  server.tool(
    "get-glossary-info",
    "Given an id, get metadata about the glossary with that id - its name, available dictionaries, and creation time. " +
      glossaryEntriesGuidance,
    {
      glossaryId,
    },
    handlers.getGlossary,
  );

  server.tool(
    "get-glossary-dictionary-entries",
    "Retrieve all the entries from a given glossary dictionary. (A glossary consists one of one or more dictionaries, each of which contains entries for a specific language pair, in one direction. For example, one dictionary could contain entries for translations from German to English, and another dictionary could contain entries for translations from English to German.) To retrieve all entries for a glossary with multiple dictionaries, use the get-glossary-info or list-glossaries tool to find out what dictionaries it contains, then use this tool for each dictionary.",
    {
      glossaryId,
      ...dictionaryLangs,
    },
    handlers.getGlossaryDictionaryEntries,
  );

  server.tool(
    "create-glossary",
    "Create a glossary holding the entries of one language pair. Pass the returned id as glossaryId to translate-text or translate-document to apply it (the translation's language pair must match the dictionary's). Add further language pairs to the same glossary with update-glossary-entries.",
    {
      name: z.string().min(1).describe("Display name for the glossary"),
      ...dictionaryLangs,
      ...glossaryEntries,
    },
    { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    handlers.createGlossary,
  );

  server.tool(
    "rename-glossary",
    "Rename a glossary. Its entries are untouched. Use list-glossaries to find the glossary id.",
    {
      glossaryId,
      name: z.string().min(1).describe("New display name for the glossary"),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    handlers.renameGlossary,
  );

  server.tool(
    "update-glossary-entries",
    "Add or change entries in the dictionary of one language pair. The entries you send are merged: a new source term is added, a source term already in the dictionary gets the target term you send, and every other entry is left alone. If the glossary has no dictionary for the language pair yet, one is created. Use replace-glossary-dictionary to remove entries instead.",
    {
      glossaryId,
      ...dictionaryLangs,
      ...glossaryEntries,
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handlers.updateGlossaryEntries,
  );

  server.tool(
    "replace-glossary-dictionary",
    "Replace every entry in the dictionary of one language pair with the entries you send: anything you leave out is deleted. Read the current entries with get-glossary-dictionary-entries first, or use update-glossary-entries to add and change entries without dropping the rest. If the glossary has no dictionary for the language pair yet, one is created.",
    {
      glossaryId,
      ...dictionaryLangs,
      ...glossaryEntries,
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handlers.replaceGlossaryDictionary,
  );

  server.tool(
    "delete-glossary-dictionary",
    "Permanently delete the dictionary of one language pair, with all its entries, from a glossary. The other dictionaries of the glossary remain. Use get-glossary-info to see which language pairs it has.",
    { glossaryId, ...dictionaryLangs },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handlers.deleteGlossaryDictionary,
  );

  server.tool(
    "delete-glossary",
    "Permanently delete a glossary and all of its dictionaries. Translations that name it will fail afterwards. Use list-glossaries to find the glossary id.",
    {
      glossaryId,
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    handlers.deleteGlossary,
  );

  server.tool(
    "list-style-rules",
    "Get a list of all style rules with metadata for each - id, name, language, and timestamps. Style rules can be applied when translating text or documents. Use the get-style-rule tool to fetch the configured rules and custom instructions of a single style rule.",
    {
      page: z.number().int().min(0).optional().describe("Page number, 0-based"),
      pageSize: z
        .number()
        .int()
        .min(1)
        .max(10)
        .optional()
        .describe("Number of style rules per page (max 10)"),
      detailed: z
        .boolean()
        .optional()
        .describe(
          "Set to true to include the configured rules and custom instructions of each rule",
        ),
    },
    handlers.listStyleRules,
  );

  server.tool(
    "get-style-rule",
    "Given an id, get a single style rule with its full detail - configured rules and custom instructions.",
    {
      styleId: z.string().describe("The unique identifier of the style rule"),
    },
    handlers.getStyleRule,
  );

  server.tool(
    "get-custom-instruction",
    "Get a single custom instruction belonging to a style rule. Use the get-style-rule tool to find out which custom instructions a style rule contains.",
    {
      styleId: z.string().describe("The unique identifier of the style rule"),
      instructionId: z.string().describe("The unique identifier of the custom instruction"),
    },
    handlers.getCustomInstruction,
  );
}
