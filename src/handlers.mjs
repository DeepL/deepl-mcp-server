import { GlossaryEntries, NotFoundError } from "deepl-node";
import { LanguageCache } from "./languages.mjs";
import { mcpContentifyText, standardizeLangCase } from "./content.mjs";
import { writingStyles, writingTones } from "./writing.mjs";

/** @param {import("deepl-node").DeepLClient} deeplClient */
export function createHandlers(deeplClient) {
  const languages = new LanguageCache(deeplClient);

  async function getSourceLanguages() {
    try {
      const sourceLanguages = await languages.get("source");
      return mcpContentifyText(sourceLanguages.list.map((lang) => JSON.stringify(lang)));
    } catch (error) {
      throw new Error(`Failed to get source languages: ${error.message}`, { cause: error });
    }
  }

  async function getTargetLanguages() {
    try {
      const targetLanguages = await languages.get("target");
      return mcpContentifyText(targetLanguages.list.map((lang) => JSON.stringify(lang)));
    } catch (error) {
      throw new Error(`Failed to get target languages: ${error.message}`, { cause: error });
    }
  }

  async function translateText({
    text,
    sourceLangCode = null,
    targetLangCode,
    formality,
    glossaryId,
    styleId,
    context,
    preserveFormatting,
    splitSentences,
    customInstructions,
  }) {
    if (sourceLangCode) {
      const sourceLanguages = await languages.get("source");
      sourceLangCode = sourceLanguages.normalize(sourceLangCode);
    }

    const targetLanguages = await languages.get("target");
    targetLangCode = targetLanguages.normalize(targetLangCode);

    try {
      const options = { formality };
      if (glossaryId) {
        options.glossary = glossaryId;
      }
      if (styleId) options.styleRule = styleId;
      if (context) options.context = context;
      if (preserveFormatting !== undefined) options.preserveFormatting = preserveFormatting;
      if (splitSentences) options.splitSentences = splitSentences;
      if (customInstructions) options.customInstructions = customInstructions;

      const result = await deeplClient.translateText(text, sourceLangCode, targetLangCode, options);
      const translations = /** @type {import('deepl-node').TextResult[]} */ (
        Array.isArray(result) ? result : [result]
      );
      const detectedSourceLangs = [...new Set(translations.map((t) => t.detectedSourceLang))];

      return mcpContentifyText([
        ...translations.map((translation) => translation.text),
        `Detected source language${detectedSourceLangs.length > 1 ? "s" : ""}: ${detectedSourceLangs.join(", ")}`,
        `Target language used: ${targetLangCode}`,
      ]);
    } catch (error) {
      throw new Error(`Translation failed: ${error.message}`, { cause: error });
    }
  }

  async function rephraseText({ text, targetLangCode, style, tone }) {
    if (targetLangCode) {
      const targetLanguages = await languages.get("target");
      targetLangCode = standardizeLangCase(targetLanguages.normalize(targetLangCode));
    }

    try {
      const result = await deeplClient.rephraseText(text, targetLangCode || null, {
        writingStyle: style,
        tone,
      });
      const rephrasings = /** @type {import('deepl-node').WriteResult[]} */ (
        Array.isArray(result) ? result : [result]
      );
      return mcpContentifyText(rephrasings.map((rephrasing) => rephrasing.text));
    } catch (error) {
      throw new Error(`Rephrasing failed: ${error.message}`, { cause: error });
    }
  }

  async function getWritingStyles() {
    return mcpContentifyText(writingStyles);
  }

  async function getWritingTones() {
    return mcpContentifyText(writingTones);
  }

  async function translateDocument({
    inputFile,
    outputFile,
    sourceLangCode,
    targetLangCode,
    formality,
    glossaryId,
    styleId,
    outputFormat,
  }) {
    if (sourceLangCode) {
      const sourceLanguages = await languages.get("source");
      sourceLangCode = sourceLanguages.normalize(sourceLangCode);
    }

    const targetLanguages = await languages.get("target");
    targetLangCode = targetLanguages.normalize(targetLangCode);

    // Generate output file name if not provided
    if (!outputFile) {
      const path = await import("path");
      const parsedPath = path.parse(inputFile);
      const extension = outputFormat ? `.${outputFormat.toLowerCase()}` : parsedPath.ext;
      outputFile = path.join(parsedPath.dir, `${parsedPath.name}_${targetLangCode}${extension}`);
    }

    try {
      const options = { formality };
      if (glossaryId) {
        options.glossary = glossaryId;
      }
      // Sent as extra body parameters, which keeps the request identical to earlier versions
      const extraBodyParameters = {};
      if (styleId) extraBodyParameters.style_id = styleId;
      if (outputFormat) extraBodyParameters.output_format = outputFormat;
      if (Object.keys(extraBodyParameters).length > 0) {
        options.extraBodyParameters = extraBodyParameters;
      }

      const result = await deeplClient.translateDocument(
        inputFile,
        outputFile,
        sourceLangCode
          ? /** @type {import('deepl-node').SourceLanguageCode} */ (sourceLangCode)
          : null,
        /** @type {import('deepl-node').TargetLanguageCode} */ (targetLangCode),
        options,
      );

      return mcpContentifyText([
        `Document translated successfully! Status: ${result.status}`,
        `Target language used: ${targetLangCode}`,
        `Characters billed: ${result.billedCharacters}`,
        `Output file: ${outputFile}`,
      ]);
    } catch (error) {
      throw new Error(`Document translation failed: ${error.message}`, { cause: error });
    }
  }

  async function listGlossaries() {
    try {
      const glossaries = await deeplClient.listMultilingualGlossaries();

      if (glossaries.length === 0) {
        return mcpContentifyText("No glossaries found");
      }

      const results = glossaries.map((glossary) => JSON.stringify(glossaryInfo(glossary), null, 2));

      return mcpContentifyText(results);
    } catch (error) {
      throw new Error(`Failed to list glossaries: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function getGlossary({ glossaryId }) {
    try {
      const glossary = await deeplClient.getMultilingualGlossary(glossaryId);
      return mcpContentifyText(JSON.stringify(glossaryInfo(glossary), null, 2));
    } catch (error) {
      throw new Error(`Failed to get glossary: ${glossaryErrorMessage(error)}`, { cause: error });
    }
  }

  async function getGlossaryDictionaryEntries({ glossaryId, sourceLangCode, targetLangCode }) {
    try {
      if (!sourceLangCode || !targetLangCode) {
        throw new Error(
          "To access a glossary dictionary, you must specify its source and target languages",
        );
      }

      const dictionarySourceLang = dictionaryLang(sourceLangCode);
      const dictionaryTargetLang = dictionaryLang(targetLangCode);

      const entriesResult = await deeplClient.getMultilingualGlossaryDictionaryEntries(
        glossaryId,
        dictionarySourceLang,
        dictionaryTargetLang,
      );

      const results = [
        `Language pair: ${dictionarySourceLang} → ${dictionaryTargetLang}`,
        "",
        "Entries:",
        JSON.stringify(entriesResult.entries.entries(), null, 2),
      ];

      return mcpContentifyText(results);
    } catch (error) {
      throw new Error(`Failed to get glossary dictionary entries: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function createGlossary({
    name,
    sourceLangCode,
    targetLangCode,
    entries,
    entriesFormat = "tsv",
  }) {
    try {
      const source = dictionaryLang(sourceLangCode);
      const target = dictionaryLang(targetLangCode);
      const glossary =
        entriesFormat === "csv"
          ? await deeplClient.createMultilingualGlossaryFromCsv(name, source, target, entries)
          : await deeplClient.createMultilingualGlossary(name, [
              dictionaryEntries(source, target, entries),
            ]);
      return mcpContentifyText(JSON.stringify(glossaryInfo(glossary), null, 2));
    } catch (error) {
      throw new Error(`Failed to create glossary: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function renameGlossary({ glossaryId, name }) {
    try {
      const glossary = await deeplClient.updateMultilingualGlossaryName(glossaryId, name);
      return mcpContentifyText(JSON.stringify(glossaryInfo(glossary), null, 2));
    } catch (error) {
      throw new Error(`Failed to rename glossary: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function updateGlossaryEntries({
    glossaryId,
    sourceLangCode,
    targetLangCode,
    entries,
    entriesFormat = "tsv",
  }) {
    try {
      const source = dictionaryLang(sourceLangCode);
      const target = dictionaryLang(targetLangCode);
      const glossary =
        entriesFormat === "csv"
          ? await deeplClient.updateMultilingualGlossaryDictionaryFromCsv(
              glossaryId,
              source,
              target,
              entries,
            )
          : await deeplClient.updateMultilingualGlossaryDictionary(
              glossaryId,
              dictionaryEntries(source, target, entries),
            );
      return mcpContentifyText(JSON.stringify(glossaryInfo(glossary), null, 2));
    } catch (error) {
      throw new Error(`Failed to update glossary entries: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function replaceGlossaryDictionary({
    glossaryId,
    sourceLangCode,
    targetLangCode,
    entries,
    entriesFormat = "tsv",
  }) {
    try {
      const source = dictionaryLang(sourceLangCode);
      const target = dictionaryLang(targetLangCode);
      const dictionary =
        entriesFormat === "csv"
          ? await deeplClient.replaceMultilingualGlossaryDictionaryFromCsv(
              glossaryId,
              source,
              target,
              entries,
            )
          : await deeplClient.replaceMultilingualGlossaryDictionary(
              glossaryId,
              dictionaryEntries(source, target, entries),
            );
      return mcpContentifyText(JSON.stringify(dictionary, null, 2));
    } catch (error) {
      throw new Error(`Failed to replace glossary dictionary: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function deleteGlossaryDictionary({ glossaryId, sourceLangCode, targetLangCode }) {
    try {
      const source = dictionaryLang(sourceLangCode);
      const target = dictionaryLang(targetLangCode);
      await deeplClient.deleteMultilingualGlossaryDictionary(glossaryId, source, target);
      return mcpContentifyText(`Deleted the ${source} → ${target} dictionary of ${glossaryId}`);
    } catch (error) {
      throw new Error(`Failed to delete glossary dictionary: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function deleteGlossary({ glossaryId }) {
    try {
      await deeplClient.deleteMultilingualGlossary(glossaryId);
      return mcpContentifyText(`Deleted glossary ${glossaryId}`);
    } catch (error) {
      throw new Error(`Failed to delete glossary: ${glossaryErrorMessage(error)}`, {
        cause: error,
      });
    }
  }

  async function listStyleRules({ page, pageSize, detailed }) {
    try {
      const styleRules = await deeplClient.getAllStyleRules(page, pageSize, detailed);

      if (styleRules.length === 0) {
        return mcpContentifyText("No style rules found");
      }

      return mcpContentifyText(
        styleRules.map((styleRule) => JSON.stringify(styleRuleInfo(styleRule), null, 2)),
      );
    } catch (error) {
      throw new Error(`Failed to list style rules: ${error.message}`, { cause: error });
    }
  }

  async function getStyleRule({ styleId }) {
    try {
      const styleRule = await deeplClient.getStyleRule(styleId);
      return mcpContentifyText(JSON.stringify(styleRuleInfo(styleRule), null, 2));
    } catch (error) {
      throw new Error(`Failed to get style rule: ${error.message}`, { cause: error });
    }
  }

  async function getCustomInstruction({ styleId, instructionId }) {
    try {
      const instruction = await deeplClient.getStyleRuleCustomInstruction(styleId, instructionId);
      return mcpContentifyText(JSON.stringify(instruction, null, 2));
    } catch (error) {
      throw new Error(`Failed to get custom instruction: ${error.message}`, { cause: error });
    }
  }

  return {
    getSourceLanguages,
    getTargetLanguages,
    translateText,
    rephraseText,
    getWritingStyles,
    getWritingTones,
    translateDocument,
    listGlossaries,
    getGlossary,
    getGlossaryDictionaryEntries,
    createGlossary,
    renameGlossary,
    updateGlossaryEntries,
    replaceGlossaryDictionary,
    deleteGlossaryDictionary,
    deleteGlossary,
    listStyleRules,
    getStyleRule,
    getCustomInstruction,
  };
}

/** @param {string} code */
function dictionaryLang(code) {
  return code.split("-")[0].toLowerCase();
}

/**
 * @param {string} sourceLangCode
 * @param {string} targetLangCode
 * @param {string} tsv
 */
function dictionaryEntries(sourceLangCode, targetLangCode, tsv) {
  let entries;
  try {
    entries = new GlossaryEntries({ tsv });
  } catch {
    // deepl-node quotes the offending entry, which is customer content
    throw new Error(
      "Invalid TSV entries: each line needs one source term, a tab, and one target term, and source terms must be unique",
    );
  }
  return { sourceLangCode, targetLangCode, entries };
}

/** @param {import('deepl-node').MultilingualGlossaryInfo} glossary */
function glossaryInfo(glossary) {
  return {
    id: glossary.glossaryId,
    name: glossary.name,
    dictionaries: glossary.dictionaries,
    creationTime: glossary.creationTime,
  };
}

// deepl-node 1 reported the configured rules of a style rule under these camelCase names, in
// this order, and dropped other categories. Kept so that the tool output does not change.
const configuredRuleCategories = [
  ["datesAndTimes", "dates_and_times"],
  ["formatting", "formatting"],
  ["numbers", "numbers"],
  ["punctuation", "punctuation"],
  ["spellingAndGrammar", "spelling_and_grammar"],
  ["styleAndTone", "style_and_tone"],
  ["vocabulary", "vocabulary"],
];

/** @param {import('deepl-node').StyleRuleInfo} styleRule */
function styleRuleInfo(styleRule) {
  const rules = styleRule.configuredRules;
  if (!rules) return { ...styleRule, configuredRules: undefined };
  return {
    ...styleRule,
    configuredRules: Object.fromEntries(
      configuredRuleCategories.map(([name, apiName]) => [name, rules[apiName] ?? undefined]),
    ),
  };
}

/**
 * deepl-node 1 had a GlossaryNotFoundError whose message starts with "Glossary not found"; 2
 * reports a plain NotFoundError. Kept so that the tool output does not change.
 * @param {Error} error
 */
function glossaryErrorMessage(error) {
  if (error instanceof NotFoundError && error.message.startsWith("Not found")) {
    return `Glossary not found${error.message.slice("Not found".length)}`;
  }
  return error.message;
}
